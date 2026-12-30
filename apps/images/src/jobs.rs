//! The in-memory transform queue, and the bound on CPU-heavy image work.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Instant;

use tokio::sync::Semaphore;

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

/// Image work off the runtime, at most `MAX_CONCURRENT` at once.
#[derive(Clone)]
pub struct Cpu(Arc<Semaphore>);

impl Cpu {
    pub fn new(permits: usize) -> Self {
        Self(Arc::new(Semaphore::new(permits)))
    }

    /// A panic in `work` is an error for this caller only.
    pub async fn run<F>(&self, work: F) -> Result<Vec<u8>, String>
    where
        F: FnOnce() -> Result<Vec<u8>, TransformError> + Send + 'static,
    {
        let permit = self
            .0
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| e.to_string())?;
        tokio::task::spawn_blocking(move || {
            // Held by the work, not the caller: a client that leaves does not free the slot.
            let _permit = permit;
            work()
        })
        .await
        .map_err(|e| format!("transform panicked: {e}"))?
        .map_err(|e| e.to_string())
    }
}

pub struct Jobs {
    /// Keys queued or running.
    ids: Mutex<HashSet<String>>,
    workers: Arc<Semaphore>,
    concurrency: usize,
    stopping: AtomicBool,
}

impl Jobs {
    pub fn new(concurrency: usize) -> Self {
        Self {
            ids: Mutex::default(),
            workers: Arc::new(Semaphore::new(concurrency)),
            concurrency,
            stopping: AtomicBool::new(false),
        }
    }

    fn ids(&self) -> MutexGuard<'_, HashSet<String>> {
        self.ids.lock().unwrap_or_else(PoisonError::into_inner)
    }

    // Claims `id` unless it is already queued or the queue is full.
    fn claim(&self, id: &str) -> bool {
        let mut ids = self.ids();
        if ids.contains(id) {
            return false;
        }
        if ids.len() >= QUEUE_CAPACITY + self.concurrency {
            tracing::warn!(target: "queue", "queue full, job dropped: {id:?}");
            return false;
        }
        ids.insert(id.to_owned())
    }

    /// Runs `job` in the background; a job whose key and format are already queued is dropped.
    pub fn enqueue(self: &Arc<Self>, job: Job, cpu: Cpu, fetcher: Arc<Fetcher>, cache: Arc<Cache>) {
        let id = format!("{}.{}", job.key, format_name(job.format));
        if !self.claim(&id) {
            return;
        }
        let jobs = self.clone();
        tokio::spawn(async move {
            if let Ok(_worker) = jobs.workers.acquire().await
                && !jobs.stopping.load(Ordering::Acquire)
            {
                run(job, &cpu, &fetcher, &cache).await;
            }
            jobs.ids().remove(&id);
        });
    }

    /// Lets running jobs finish and drops the queued ones.
    pub async fn stop(&self) {
        self.stopping.store(true, Ordering::Release);
        // The semaphore is fair: every queued job leaves before this gets all the permits.
        let all = u32::try_from(self.concurrency).unwrap_or(u32::MAX);
        let _ = self.workers.acquire_many(all).await;
    }
}

async fn run(job: Job, cpu: &Cpu, fetcher: &Fetcher, cache: &Cache) {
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
        let out = cpu
            .run(move || transform::apply(&bytes, &modifiers, format, gif_source))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claims_are_deduplicated_and_bounded() {
        let jobs = Jobs::new(1);
        assert!(jobs.claim("a.webp"));
        assert!(!jobs.claim("a.webp"));
        for i in 0..QUEUE_CAPACITY {
            assert!(jobs.claim(&i.to_string()));
        }
        assert!(!jobs.claim("one too many"));
    }

    #[tokio::test]
    async fn a_panicking_transform_fails_only_its_caller() {
        let cpu = Cpu::new(1);
        let failed = cpu.run(|| panic!("boom")).await;
        assert!(failed.expect_err("panic").contains("panicked"));
        assert_eq!(cpu.run(|| Ok(vec![1])).await, Ok(vec![1]));
    }
}
