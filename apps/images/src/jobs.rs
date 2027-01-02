//! The in-memory transform queue, and the bounds on CPU- and memory-heavy image work.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use tokio::sync::{OwnedSemaphorePermit, RwLock, Semaphore};

use crate::cache::Cache;
use crate::riapi::format_name;
use crate::source::{Fetcher, Source};
use crate::transform::{self, TransformError};
use crate::types::{Format, Modifiers};

// Jobs waiting for a worker. Over it a job is dropped: the next request enqueues it again.
const QUEUE_CAPACITY: usize = 1000;

/// A background transform. `key` is the cache key without its format suffix.
pub struct Job {
    pub source: Source,
    pub modifiers: Modifiers,
    pub format: Format,
    pub key: String,
    pub gif_source: bool,
}

const MIB: u64 = 1 << 20;
// Work up to this needs no share of the budget, so small images never wait behind large ones.
const SMALL_WORK: u64 = 32 * MIB;
// Without a container limit.
const DEFAULT_BUDGET: u64 = 1024 * MIB;

/// Half the container's memory limit. The rest is for source bytes, small work and the caches.
pub fn memory_budget() -> u64 {
    // cgroup v2, then v1. An unlimited v2 reads "max", an unlimited v1 a huge number.
    [
        "/sys/fs/cgroup/memory.max",
        "/sys/fs/cgroup/memory/memory.limit_in_bytes",
    ]
    .iter()
    .find_map(|path| std::fs::read_to_string(path).ok())
    .and_then(|limit| limit.trim().parse::<u64>().ok())
    .filter(|&limit| limit < 1 << 50)
    .map_or(DEFAULT_BUDGET, |limit| limit / 2)
}

/// A share of the memory budget, freed on drop. Empty for small work.
#[derive(Debug)]
pub struct Memory {
    _share: Option<OwnedSemaphorePermit>,
}

/// Image work off the runtime: at most `MAX_CONCURRENT` at once, and at most the memory budget
/// in large ones.
#[derive(Clone)]
pub struct Cpu {
    slots: Arc<Semaphore>,
    /// In MiB. Tokio's semaphore is first come, first served: small jobs cannot starve a large one.
    memory: Arc<Semaphore>,
    budget_mib: u32,
}

impl Cpu {
    pub fn new(permits: usize, budget: u64) -> Self {
        let budget_mib = u32::try_from(budget / MIB).unwrap_or(u32::MAX).max(1);
        Self {
            slots: Arc::new(Semaphore::new(permits)),
            memory: Arc::new(Semaphore::new(budget_mib as usize)),
            budget_mib,
        }
    }

    // A job over the whole budget takes all of it, and so runs alone.
    fn share(&self, bytes: u64) -> Option<u32> {
        (bytes > SMALL_WORK)
            .then(|| u32::try_from(bytes.div_ceil(MIB)).unwrap_or(u32::MAX))
            .map(|mib| mib.min(self.budget_mib))
    }

    /// The share for `bytes`, if it is free now.
    pub fn try_reserve(&self, bytes: u64) -> Option<Memory> {
        match self.share(bytes) {
            None => Some(Memory { _share: None }),
            Some(mib) => self
                .memory
                .clone()
                .try_acquire_many_owned(mib)
                .ok()
                .map(|permit| Memory {
                    _share: Some(permit),
                }),
        }
    }

    /// Waits for the share for `bytes`.
    pub async fn reserve(&self, bytes: u64) -> Result<Memory, String> {
        let Some(mib) = self.share(bytes) else {
            return Ok(Memory { _share: None });
        };
        let permit = self.memory.clone().acquire_many_owned(mib).await;
        Ok(Memory {
            _share: Some(permit.map_err(|e| e.to_string())?),
        })
    }

    /// A panic in `work` is an error for this caller only.
    pub async fn run<F>(&self, memory: Memory, work: F) -> Result<Vec<u8>, String>
    where
        F: FnOnce() -> Result<Vec<u8>, TransformError> + Send + 'static,
    {
        // Memory before the slot: waiting for memory must not hold up small work.
        let slot = self
            .slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| e.to_string())?;
        tokio::task::spawn_blocking(move || {
            // Held by the work, not the caller: a client that leaves does not free them.
            let held = (slot, memory);
            let out = work();
            // A large job's pages go back to the system now, not when the allocator next runs.
            if held.1._share.is_some() {
                mimalloc::collect(true);
            }
            out
        })
        .await
        .map_err(|e| format!("transform panicked: {e}"))?
        .map_err(|e| e.to_string())
    }
}

/// A claimed key, freed on drop, so a panic cannot leave it claimed until restart.
struct Claim {
    jobs: Arc<Jobs>,
    id: String,
}

impl Drop for Claim {
    fn drop(&mut self) {
        self.jobs.ids().remove(&self.id);
    }
}

pub struct Jobs {
    /// Keys queued or running.
    ids: Mutex<HashSet<String>>,
    workers: Arc<Semaphore>,
    /// Read by every job past the queue, including one that gave its worker up to wait for memory.
    running: RwLock<()>,
    concurrency: usize,
    stopping: AtomicBool,
}

impl Jobs {
    pub fn new(concurrency: usize) -> Self {
        Self {
            ids: Mutex::default(),
            workers: Arc::new(Semaphore::new(concurrency)),
            running: RwLock::default(),
            concurrency,
            stopping: AtomicBool::new(false),
        }
    }

    fn ids(&self) -> MutexGuard<'_, HashSet<String>> {
        self.ids.lock().unwrap_or_else(PoisonError::into_inner)
    }

    // Claims `id` unless it is already queued or the queue is full.
    fn claim(self: &Arc<Self>, id: String) -> Option<Claim> {
        let mut ids = self.ids();
        if ids.contains(&id) {
            return None;
        }
        if ids.len() >= QUEUE_CAPACITY + self.concurrency {
            tracing::warn!(target: "queue", "queue full, job dropped: {id:?}");
            return None;
        }
        ids.insert(id.clone());
        Some(Claim {
            jobs: self.clone(),
            id,
        })
    }

    /// Runs `job` in the background; a job whose key and format are already queued is dropped.
    pub fn enqueue(self: &Arc<Self>, job: Job, cpu: Cpu, fetcher: Arc<Fetcher>, cache: Arc<Cache>) {
        let id = format!("{}.{}", job.key, format_name(job.format));
        let Some(claim) = self.claim(id) else {
            return;
        };
        tokio::spawn(async move {
            let jobs = &claim.jobs;
            if let Ok(worker) = jobs.workers.clone().acquire_owned().await
                && !jobs.stopping.load(Ordering::Acquire)
            {
                let _running = jobs.running.read().await;
                jobs.run(worker, job, &cpu, &fetcher, &cache).await;
            }
        });
    }

    /// Lets running jobs finish and drops the queued ones.
    pub async fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
        // The semaphore is fair: every queued job leaves before this gets all the permits.
        let all = u32::try_from(self.concurrency).unwrap_or(u32::MAX);
        let _ = self.workers.acquire_many(all).await;
        let _ = self.running.write().await;
    }

    async fn run(
        &self,
        worker: OwnedSemaphorePermit,
        job: Job,
        cpu: &Cpu,
        fetcher: &Fetcher,
        cache: &Cache,
    ) {
        let started = Instant::now();
        let Job {
            source,
            modifiers,
            format,
            key,
            gif_source,
        } = job;
        let name = format_name(format);
        let done = async {
            let bytes = fetcher.read(&source).await?;
            let plan = transform::plan(&bytes, &modifiers, format, gif_source);
            let weight = plan.weight;
            let mut worker = Some(worker);
            let memory = match cpu.try_reserve(weight) {
                Some(memory) => memory,
                None => {
                    // Other jobs can use the worker meanwhile.
                    drop(worker.take());
                    let memory = cpu.reserve(weight).await?;
                    if self.stopping.load(Ordering::Acquire) {
                        return Err("dropped: shutting down".to_owned());
                    }
                    memory
                }
            };
            let out = cpu
                .run(memory, move || {
                    transform::execute(&bytes, &modifiers, &plan)
                })
                .await?;
            let len = out.len();
            cache.put(&source, &key, name, out.into()).await?;
            Ok::<_, String>(len)
        }
        .await;
        let ms = started.elapsed().as_millis();
        match done {
            Ok(len) => {
                tracing::info!(target: "queue", "transform completed: {key:?} -> {name} ({len}b, {ms}ms)");
            }
            Err(reason) => {
                tracing::error!(target: "queue", "transform failed: {key:?} ({ms}ms): {reason}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claims_are_deduplicated_and_bounded() {
        let jobs = Arc::new(Jobs::new(1));
        let claim = |id: &str| jobs.claim(id.to_owned());
        let mut held = vec![claim("a.webp").expect("new")];
        assert!(claim("a.webp").is_none());
        held.extend((0..QUEUE_CAPACITY).map(|i| claim(&i.to_string()).expect("room")));
        assert!(claim("one too many").is_none());
    }

    #[tokio::test]
    async fn a_panicking_job_frees_its_claim() {
        let jobs = Arc::new(Jobs::new(1));
        let claim = jobs.claim("a.webp".to_owned()).expect("new");
        let job = tokio::spawn(async move {
            let _claim = claim;
            panic!("boom");
        });
        assert!(job.await.is_err());
        assert!(jobs.claim("a.webp".to_owned()).is_some());
    }

    #[tokio::test]
    async fn a_failed_transform_fails_only_its_caller_and_frees_its_share() {
        let cpu = Cpu::new(1, 100 * MIB);
        let whole = || cpu.try_reserve(100 * MIB).expect("budget is free");
        let failed = cpu.run(whole(), || panic!("boom")).await;
        assert!(failed.expect_err("panic").contains("panicked"));
        let failed = cpu.run(whole(), || Err(TransformError("no".into()))).await;
        assert_eq!(failed, Err("no".into()));
        assert_eq!(cpu.run(whole(), || Ok(vec![1])).await, Ok(vec![1]));
    }

    #[tokio::test]
    async fn work_over_the_budget_runs_alone_and_small_work_needs_none() {
        let cpu = Cpu::new(2, 100 * MIB);
        let huge = cpu.try_reserve(1000 * MIB).expect("alone");
        assert!(cpu.try_reserve(SMALL_WORK + 1).is_none());
        assert!(cpu.try_reserve(SMALL_WORK).is_some());
        drop(huge);
        assert!(cpu.try_reserve(SMALL_WORK + 1).is_some());
    }

    #[tokio::test]
    async fn a_large_job_is_not_overtaken_while_it_waits() {
        let cpu = Cpu::new(2, 100 * MIB);
        let first = cpu.try_reserve(60 * MIB).expect("free");
        let mut large = std::pin::pin!(cpu.reserve(90 * MIB));
        let waiting = tokio::time::timeout(std::time::Duration::from_millis(10), &mut large).await;
        assert!(waiting.is_err());
        assert!(cpu.try_reserve(40 * MIB).is_none());
        drop(first);
        assert!(large.await.is_ok());
    }
}
