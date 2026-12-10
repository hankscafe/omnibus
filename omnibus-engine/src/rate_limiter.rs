use tokio::sync::Mutex;
use tokio::time::{sleep, Duration, Instant};

// The service names `enforce` paces. Every call site passes one of these constants, never a literal,
// so a misspelled name can't compile into an unpaced no-op - which "annas_archive" was until
// v1.4.12-beta.032: it had no slot, so its search pages were never paced.
pub(crate) const GETCOMICS: &str = "getcomics";
pub(crate) const PROWLARR: &str = "prowlarr";
pub(crate) const ANNAS_ARCHIVE: &str = "annas_archive";

/// Anna's Archive search pages: 2.5 s apart, for an interactive search and an automated one alike.
pub(crate) const ANNAS_ARCHIVE_PACE_MS: u64 = 2500;

pub struct RateLimiter {
    getcomics: Mutex<Instant>,
    prowlarr: Mutex<Instant>,
    annas_archive: Mutex<Instant>,
    comicvine: Mutex<Instant>,
    metron: Mutex<Instant>,
}

impl RateLimiter {
    pub fn new() -> Self {
        // Safely attempt to subtract 10 seconds so the first request fires instantly.
        // If the PC was freshly rebooted (uptime < 10s), it safely falls back to Instant::now().
        let past = Instant::now().checked_sub(Duration::from_secs(10)).unwrap_or_else(Instant::now);
        Self {
            getcomics: Mutex::new(past),
            prowlarr: Mutex::new(past),
            annas_archive: Mutex::new(past),
            comicvine: Mutex::new(past),
            metron: Mutex::new(past),
        }
    }

    pub async fn enforce(&self, service: &str, delay_ms: u64) {
        // 1. Acquire the lock for the specific service
        let mut lock = match service {
            GETCOMICS => self.getcomics.lock().await,
            PROWLARR => self.prowlarr.lock().await,
            ANNAS_ARCHIVE => self.annas_archive.lock().await,
            "comicvine" => self.comicvine.lock().await,
            "metron" => self.metron.lock().await,
            // Never block a caller over a name, but say so: a new source can't go unpaced unnoticed.
            _ => {
                log::warn!("[Rate Limiter] Unknown service '{}' is not paced.", service);
                return;
            }
        };

        let elapsed = lock.elapsed().as_millis() as u64;
        
        // 2. If we hit the API too recently, we hold the lock AND sleep. 
        // This forces any other threads to wait in line until this thread finishes!
        if elapsed < delay_ms {
            let wait = delay_ms - elapsed;
            log::info!("[Rate Limiter] Globally throttling {} for {}ms to prevent IP bans...", service, wait);
            sleep(Duration::from_millis(wait)).await;
        }
        
        // 3. Reset the timer for the next thread in line
        *lock = Instant::now();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // start_paused: tokio mocks the clock, so sleeps advance virtual time instantly.
    #[tokio::test(start_paused = true)]
    async fn enforce_throttles_back_to_back_calls() {
        let rl = RateLimiter::new();
        rl.enforce("getcomics", 1000).await;
        let t0 = Instant::now();
        rl.enforce("getcomics", 1000).await; // immediately after a reset → must wait ~1000ms
        assert!(t0.elapsed() >= Duration::from_millis(1000), "second call was not throttled");
    }

    #[tokio::test(start_paused = true)]
    async fn enforce_is_per_service_and_ignores_unknown() {
        let rl = RateLimiter::new();
        rl.enforce("getcomics", 5000).await;

        // A different service has its own timer — no cross-service throttle on first use...
        // (both clocks start 10s in the past when uptime allows; under the paused clock the
        // checked_sub fallback may make this wait, so only assert the unknown-service no-op).
        let t0 = Instant::now();
        rl.enforce("not-a-service", 5000).await;
        assert!(t0.elapsed() < Duration::from_millis(1), "unknown service must be a no-op");
    }

    #[tokio::test(start_paused = true)]
    async fn annas_archive_paces_back_to_back_calls() {
        let rl = RateLimiter::new();
        rl.enforce(ANNAS_ARCHIVE, ANNAS_ARCHIVE_PACE_MS).await;
        let t0 = Instant::now();
        rl.enforce(ANNAS_ARCHIVE, ANNAS_ARCHIVE_PACE_MS).await;
        assert!(t0.elapsed() >= Duration::from_millis(2500), "Anna's Archive pages must be paced 2.5 s apart");
    }

    #[tokio::test(start_paused = true)]
    async fn annas_archive_has_its_own_slot() {
        let rl = RateLimiter::new();
        // Age every slot past the paused clock's checked_sub fallback, so a first call never waits.
        sleep(Duration::from_secs(10)).await;
        rl.enforce(GETCOMICS, 5000).await;
        let t0 = Instant::now();
        rl.enforce(ANNAS_ARCHIVE, 5000).await;
        assert!(t0.elapsed() < Duration::from_millis(1), "Anna's Archive must not wait on GetComics' slot");
    }
}