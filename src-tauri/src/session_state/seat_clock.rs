//! The clock of the seats: Unix milliseconds that stand still while the PC sleeps
//! and do not jump when its clock is set. No wait runs out during sleep.
//!
//! Only times the outside writes are on the PC's own clock: those in the records,
//! when a hook ran, when a limit is lifted and when a schedule is due.

use super::unix_epoch_millis;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

/// Smaller differences are the two clocks not running at the same speed.
const JUMP_MS: i64 = 2_000;

#[derive(Debug)]
struct SeatClock {
    /// The PC's clock minus the time awake, when the app began.
    base: i64,
    /// Since when, on this clock, the PC's clock is this far ahead of it.
    jumps: Vec<(i64, i64)>,
}

impl SeatClock {
    fn new(wall: i64, awake: i64) -> Self {
        Self { base: wall - awake, jumps: Vec::new() }
    }

    fn read(&mut self, wall: i64, awake: i64) -> i64 {
        let now = awake + self.base;
        let ahead = wall - now;
        if (ahead - self.ahead()).abs() >= JUMP_MS {
            self.jumps.push((now, ahead));
        }
        now
    }

    fn ahead(&self) -> i64 {
        self.jumps.last().map_or(0, |(_, ahead)| *ahead)
    }

    fn to_wall(&self, at: i64) -> i64 {
        let jump = self.jumps.iter().rev().find(|(from, _)| *from <= at);
        at + jump.map_or(0, |(_, ahead)| *ahead)
    }

    /// A time during a sleep is the moment the PC fell asleep.
    fn from_wall(&self, at: i64) -> i64 {
        let mut end = i64::MAX;
        for (from, ahead) in self.jumps.iter().rev() {
            if at - ahead >= *from {
                return (at - ahead).min(end);
            }
            end = *from;
        }
        at.min(end)
    }
}

fn clock() -> MutexGuard<'static, SeatClock> {
    static CLOCK: OnceLock<Mutex<SeatClock>> = OnceLock::new();
    CLOCK
        .get_or_init(|| Mutex::new(SeatClock::new(wall(), awake())))
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

fn wall() -> i64 {
    unix_epoch_millis() as i64
}

fn awake() -> i64 {
    crate::watchdog::awake_ms() as i64
}

pub fn now() -> u64 {
    clock().read(wall(), awake()) as u64
}

/// How far the PC's clock is ahead of this one.
pub fn wall_ahead() -> i64 {
    clock().ahead()
}

pub fn to_wall(at: u64) -> u64 {
    clock().to_wall(at as i64) as u64
}

pub fn from_wall(at: u64) -> u64 {
    clock().from_wall(at as i64) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sleep_passes_no_time_and_both_clocks_can_be_told_from_each_other() {
        let mut clock = SeatClock::new(1_000_000, 500);
        assert_eq!(clock.read(1_010_000, 10_500), 1_010_000);
        // Asleep for 100 s.
        assert_eq!(clock.read(1_111_000, 11_500), 1_011_000);
        assert_eq!(clock.ahead(), 100_000);
        assert_eq!(clock.to_wall(1_010_000), 1_010_000, "before the sleep");
        assert_eq!(clock.to_wall(1_012_000), 1_112_000);
        assert_eq!(clock.from_wall(1_112_000), 1_012_000);
        assert_eq!(clock.from_wall(1_050_000), 1_011_000, "during the sleep");
        assert_eq!(clock.from_wall(1_010_000), 1_010_000);
        // Asleep again, for 50 s.
        assert_eq!(clock.read(1_171_000, 21_500), 1_021_000);
        assert_eq!(clock.from_wall(1_130_000), 1_021_000, "during the second sleep");
        assert_eq!(clock.from_wall(1_112_000), 1_012_000, "between the two");
    }

    #[test]
    fn setting_the_clock_of_the_pc_back_does_not_move_this_one() {
        let mut clock = SeatClock::new(1_000_000, 0);
        assert_eq!(clock.read(940_000, 1_000), 1_001_000);
        assert_eq!(clock.to_wall(1_001_000), 940_000);
        assert_eq!(clock.from_wall(945_000), 1_006_000);
    }

    #[test]
    fn a_small_drift_is_not_a_jump() {
        let mut clock = SeatClock::new(1_000_000, 0);
        clock.read(1_061_500, 60_000);
        assert_eq!(clock.ahead(), 0);
    }
}
