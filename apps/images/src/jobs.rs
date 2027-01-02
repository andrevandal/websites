//! The in-memory transform queue, and the bounds on CPU- and memory-heavy image work.

use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasher, RandomState};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tokio::sync::{OwnedSemaphorePermit, RwLock, Semaphore};

use crate::cache::Cache;
use crate::riapi::format_name;
use crate::source::{Fetcher, Source};
use crate::transform::{self, TransformError};
use crate::types::{Format, Modifiers};

// Jobs waiting for a worker. Over it a job is dropped: the next request enqueues it again.
const QUEUE_CAPACITY: usize = 1000;
// How long a source that could not be transformed is left alone, and how many are remembered.
const FAILED_TTL: Duration = Duration::from_secs(300);
const FAILED_CAPACITY: usize = 1000;
// How many AVIF jobs that stored something else are remembered.
const FALLBACK_CAPACITY: usize = 10_000;

/// A background transform. `key` is the cache key without its format suffix.
pub struct Job {
    pub source: Source,
    pub modifiers: Modifiers,
    pub format: Format,
    pub key: String,
    /// An AVIF that the client did not ask for by name and that it can take as WebP: store WebP
    /// if the source is animated, or AVIF is too large for the container.
    pub webp_fallback: bool,
}

impl Job {
    /// The key and format of what an AVIF job stores when it cannot store its own: WebP, or for a
    /// client that cannot take that, the first frame of an animation. That frame gets a name of
    /// its own, so that it is not served to a client that can play the animation.
    pub fn switched_to(&self) -> (String, &'static str) {
        if self.webp_fallback {
            (self.key.clone(), format_name(Format::Webp))
        } else {
            (format!("{}.still", self.key), format_name(Format::Avif))
        }
    }

    fn id(&self) -> String {
        let mut id = format!("{}.{}", self.key, format_name(self.format));
        // A client without WebP must not settle the matter for one with it.
        if self.webp_fallback {
            id.push_str("+webp");
        }
        // A changed file is a new job.
        if let Some(mtime) = self.source.mtime_ms() {
            id = format!("{id}@{mtime}");
        }
        id
    }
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

    // A job over the whole budget takes all of it, and so runs alone. Half as much again is three
    // quarters of the container: past that the kernel would kill the service, not just the job.
    fn share(&self, bytes: u64) -> Result<Option<u32>, String> {
        if bytes <= SMALL_WORK {
            return Ok(None);
        }
        let mib = u32::try_from(bytes.div_ceil(MIB)).unwrap_or(u32::MAX);
        let most = self.budget_mib.saturating_add(self.budget_mib / 2);
        if mib > most {
            return Err(format!(
                "needs {mib} MiB of memory, and one job may hold {most} MiB"
            ));
        }
        Ok(Some(mib.min(self.budget_mib)))
    }

    /// Whether `bytes` of work is ever let in.
    fn fits(&self, bytes: u64) -> bool {
        self.share(bytes).is_ok()
    }

    /// The share for `bytes`, if it is free now and not refused.
    pub fn try_reserve(&self, bytes: u64) -> Option<Memory> {
        match self.share(bytes).ok()? {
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

    /// Waits for the share for `bytes`; work too large for the container is an error.
    pub async fn reserve(&self, bytes: u64) -> Result<Memory, String> {
        let Some(mib) = self.share(bytes)? else {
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
    /// Jobs whose transform failed, and when. Held by the hash of their id, as the request chooses
    /// how long that is.
    failed: Mutex<HashMap<u64, Instant>>,
    /// AVIF jobs that stored something else (`Job::switched_to`), hashed the same way. The source
    /// decides it, so it holds until the service restarts.
    fallbacks: Mutex<HashSet<u64>>,
    hasher: RandomState,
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
            failed: Mutex::default(),
            fallbacks: Mutex::default(),
            hasher: RandomState::new(),
            workers: Arc::new(Semaphore::new(concurrency)),
            running: RwLock::default(),
            concurrency,
            stopping: AtomicBool::new(false),
        }
    }

    fn ids(&self) -> MutexGuard<'_, HashSet<String>> {
        self.ids.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Nothing is queued or running.
    #[cfg(test)]
    pub fn is_idle(&self) -> bool {
        self.ids().is_empty()
    }

    fn failed(&self) -> MutexGuard<'_, HashMap<u64, Instant>> {
        self.failed.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn fallbacks(&self) -> MutexGuard<'_, HashSet<u64>> {
        self.fallbacks
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Whether `id` failed a moment ago.
    fn failed_lately(&self, id: &str) -> bool {
        let id = self.hasher.hash_one(id);
        self.failed()
            .get(&id)
            .is_some_and(|at| at.elapsed() < FAILED_TTL)
    }

    fn remember_failure(&self, id: &str) {
        let mut failed = self.failed();
        if failed.len() >= FAILED_CAPACITY {
            failed.retain(|_, at| at.elapsed() < FAILED_TTL);
            // shortcut: forgets all when full; evict the oldest if that many failures are normal.
            if failed.len() >= FAILED_CAPACITY {
                failed.clear();
            }
        }
        failed.insert(self.hasher.hash_one(id), Instant::now());
    }

    fn remember_fallback(&self, id: &str) {
        let mut fallbacks = self.fallbacks();
        // shortcut: forgets all when full; evict the oldest if that many switches are normal.
        if fallbacks.len() >= FALLBACK_CAPACITY {
            fallbacks.clear();
        }
        fallbacks.insert(self.hasher.hash_one(id));
    }

    fn switched(&self, id: &str) -> bool {
        self.fallbacks().contains(&self.hasher.hash_one(id))
    }

    /// Whether `job` is known to be stored where `switched_to` says.
    pub fn fell_back(&self, job: &Job) -> bool {
        self.switched(&job.id())
    }

    /// Lets `job` run again.
    pub fn forget(&self, job: &Job) {
        self.fallbacks().remove(&self.hasher.hash_one(job.id()));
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

    /// Runs `job` in the background; a job whose key and format are already queued is dropped, and
    /// so is one whose transform failed a moment ago.
    pub fn enqueue(self: &Arc<Self>, job: Job, cpu: Cpu, fetcher: Arc<Fetcher>, cache: Arc<Cache>) {
        let id = job.id();
        if self.failed_lately(&id) || self.switched(&id) {
            return;
        }
        let Some(claim) = self.claim(id) else {
            return;
        };
        tokio::spawn(async move {
            let jobs = &claim.jobs;
            if let Ok(worker) = jobs.workers.clone().acquire_owned().await
                && !jobs.stopping.load(Ordering::Acquire)
            {
                let _running = jobs.running.read().await;
                jobs.run(&claim.id, worker, job, &cpu, &fetcher, &cache)
                    .await;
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
        id: &str,
        worker: OwnedSemaphorePermit,
        job: Job,
        cpu: &Cpu,
        fetcher: &Fetcher,
        cache: &Cache,
    ) {
        let started = Instant::now();
        let (other_key, other_name) = job.switched_to();
        let Job {
            source,
            modifiers,
            format,
            mut key,
            webp_fallback,
        } = job;
        let mut name = format_name(format);
        // Set when the same bytes would fail again; a failed fetch or upload may not.
        let mut hopeless = false;
        let mut fell_back = false;
        let done = async {
            let bytes = fetcher.read(&source).await?;
            let mut plan = transform::plan(&bytes, &modifiers, format);
            // AVIF output does not move.
            let animated = format == Format::Avif && transform::is_animated(&bytes);
            if animated || (webp_fallback && !cpu.fits(plan.weight)) {
                fell_back = true;
                (key, name) = (other_key, other_name);
                // `Full` is an entry too: nothing to make.
                if !matches!(cache.get(&source, &key, name).await, Ok(None)) {
                    return Ok(None);
                }
                if webp_fallback {
                    // WebP takes less than half the memory of AVIF.
                    plan = transform::plan(&bytes, &modifiers, Format::Webp);
                }
            }
            let weight = plan.weight;
            let mut worker = Some(worker);
            let memory = match cpu.try_reserve(weight) {
                Some(memory) => memory,
                None => {
                    // Other jobs can use the worker meanwhile.
                    drop(worker.take());
                    let memory = cpu.reserve(weight).await.inspect_err(|_| hopeless = true)?;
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
                .await
                .inspect_err(|_| hopeless = true)?;
            let len = out.len();
            cache.put(&source, &key, name, out.into()).await?;
            Ok::<_, String>(Some(len))
        }
        .await;
        // A stored fallback is remembered as well: the AVIF would not be made next time either.
        if fell_back && done.is_ok() {
            self.remember_fallback(id);
        } else if hopeless {
            self.remember_failure(id);
        }
        let ms = started.elapsed().as_millis();
        match done {
            Ok(Some(len)) => {
                tracing::info!(target: "queue", "transform completed: {key:?} -> {name} ({len}b, {ms}ms)");
            }
            Ok(None) => {}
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
        let huge = cpu.try_reserve(150 * MIB).expect("alone");
        assert!(cpu.try_reserve(SMALL_WORK + 1).is_none());
        assert!(cpu.try_reserve(SMALL_WORK).is_some());
        drop(huge);
        assert!(cpu.try_reserve(SMALL_WORK + 1).is_some());
    }

    #[tokio::test]
    async fn work_the_container_cannot_hold_is_refused() {
        let cpu = Cpu::new(2, 100 * MIB);
        assert!(cpu.try_reserve(151 * MIB).is_none());
        let refused = cpu.reserve(151 * MIB).await.expect_err("refused");
        assert!(refused.contains("151 MiB"), "{refused}");
    }

    #[tokio::test]
    async fn a_source_that_cannot_be_transformed_is_not_tried_again_at_once() {
        let dir = crate::test_dir("failed-jobs");
        std::fs::write(dir.join("a.svg"), "<svg/>").expect("write");
        let path = dir.join("kv.db");
        let config = crate::config::test_config(&[("KV_PATH", path.to_str().expect("utf8"))]);
        let kv = Arc::new(crate::kv::Kv::open(&path, config.kv_max_bytes).expect("kv"));
        let cache = Arc::new(Cache::new(kv, &config).expect("cache"));
        let fetcher = Arc::new(Fetcher::new(Vec::new()).expect("client"));
        let jobs = Arc::new(Jobs::new(1));
        let cpu = Cpu::new(1, 100 * MIB);
        let enqueue = |file: &str, mtime_ms| {
            let job = Job {
                source: Source {
                    id: file.into(),
                    location: crate::source::Location::Fs {
                        path: dir.join(file),
                        mtime_ms,
                    },
                },
                modifiers: Modifiers::default(),
                format: Format::Png,
                key: file.into(),
                webp_fallback: false,
            };
            jobs.enqueue(job, cpu.clone(), fetcher.clone(), cache.clone());
            !jobs.ids().is_empty()
        };
        let finished = || async {
            while !jobs.ids().is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        };
        assert!(enqueue("a.svg", 1));
        finished().await;
        assert!(!enqueue("a.svg", 1), "failed a moment ago");
        assert!(enqueue("a.svg", 2), "the file changed");
        finished().await;
        // A source that could not be read may well be readable next time.
        assert!(enqueue("gone.png", 1));
        finished().await;
        assert!(enqueue("gone.png", 1));
    }

    /// A request chooses its modifiers, and so how long an id is.
    #[test]
    fn a_remembered_failure_costs_the_same_whatever_its_id() {
        let jobs = Jobs::new(1);
        let id = "x".repeat(60_000);
        jobs.remember_failure(&id);
        assert!(jobs.failed_lately(&id));
        assert!(!jobs.failed_lately("y"));
        assert!(jobs.failed().keys().all(|key| size_of_val(key) == 8));
    }

    #[test]
    fn switches_to_webp_are_bounded_and_apart_from_failures() {
        let jobs = Jobs::new(1);
        jobs.remember_fallback("first");
        for i in 1..FALLBACK_CAPACITY {
            jobs.remember_fallback(&i.to_string());
        }
        // Failures, however many, push no switch out.
        for i in 0..=FAILED_CAPACITY {
            jobs.remember_failure(&i.to_string());
        }
        assert!(jobs.switched("first"));
        jobs.remember_fallback("one too many");
        assert_eq!(jobs.fallbacks().len(), 1);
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
