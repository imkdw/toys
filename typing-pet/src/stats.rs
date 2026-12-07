//! 오늘의 타이핑 통계: 오늘 친 키 수와 가장 빨랐던 1분의 타수 (메뉴에 한 줄로 보인다).
//!
//! 원칙:
//! - 키 값은 보지 않는다. 횟수만 센다 (Shift 같은 수식키만 누른 것은 세지 않는다).
//! - 디스크에는 날짜와 숫자 두 개만 남긴다 (설정 파일 옆의 `stats.toml`). 날짜가 바뀌면 0 으로 돌아간다.
//! - 메뉴에서 끄면 세지도 저장하지도 않고, 남아 있던 파일도 지운다.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::input::Input;

/// 분당 타수를 재는 창 길이.
pub const WINDOW: Duration = Duration::from_secs(60);

/// 디스크에 남기는 하루치.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Day {
    /// 이 맥 시간대의 날짜 (`YYYY-MM-DD`).
    pub date: String,
    /// 오늘 친 키 수.
    pub keys: u64,
    /// 가장 빨랐던 1분 (연속 60초) 의 키 수.
    pub best_minute: u32,
}

#[derive(Debug, Default)]
pub struct Stats {
    day: Day,
    /// 최근 [`WINDOW`] 안에 친 키의 시각.
    recent: VecDeque<Instant>,
    /// 마지막 저장 뒤로 바뀌었다.
    dirty: bool,
}

impl Stats {
    /// `saved`: 디스크에서 읽은 값. 날짜가 `today` 가 아니면 버리고 0 에서 시작한다.
    pub fn new(saved: Option<Day>, today: &str) -> Self {
        let day = saved.filter(|d| d.date == today).unwrap_or_else(|| Day { date: today.to_string(), ..Day::default() });
        Self { day, recent: VecDeque::new(), dirty: false }
    }

    pub fn day(&self) -> &Day {
        &self.day
    }

    /// 저장할 것이 있는가.
    pub fn dirty(&self) -> bool {
        self.dirty
    }

    /// 입력 하나를 반영한다. 메뉴에 보이는 값이 바뀌었으면 true (키를 셌거나 날짜가 넘어갔다).
    /// 마우스 입력은 세지 않지만 날짜가 넘어갔는지는 같이 본다.
    pub fn on_input(&mut self, input: Input, today: &str, at: Instant) -> bool {
        let rolled = self.day.date != today;
        if rolled {
            // 자정을 넘긴 창의 키는 새 날의 기록에 넣지 않는다
            self.day = Day { date: today.to_string(), ..Day::default() };
            self.recent.clear();
            self.dirty = true;
        }
        let Input::Key(code) = input else { return rolled };
        if is_modifier(code) {
            return rolled;
        }
        self.day.keys += 1;
        self.recent.push_back(at);
        while self.recent.front().is_some_and(|t| at.saturating_duration_since(*t) >= WINDOW) {
            self.recent.pop_front();
        }
        self.day.best_minute = self.day.best_minute.max(self.recent.len() as u32);
        self.dirty = true;
        true
    }

    /// 메뉴에 보일 한 줄. 예: `오늘 12,340타 (최고 분당 412타)`.
    pub fn label(&self) -> String {
        if self.day.keys == 0 {
            return "오늘 0타".into();
        }
        format!("오늘 {}타 (최고 분당 {}타)", group(self.day.keys), group(self.day.best_minute as u64))
    }

    /// 설정 파일 옆의 `stats.toml` (`TYPING_PET_CONFIG` 로 설정 경로를 바꾸면 그 옆).
    pub fn path() -> Option<PathBuf> {
        crate::config::Config::path().and_then(|p| p.parent().map(|d| d.join("stats.toml")))
    }

    /// 파일이 없거나 깨졌으면 None.
    pub fn load(path: &Path) -> Option<Day> {
        toml::from_str(&std::fs::read_to_string(path).ok()?).ok()
    }

    /// 바뀐 것이 있을 때만 쓴다 (임시 파일에 쓰고 바꿔치기).
    pub fn save(&mut self, path: &Path) -> std::io::Result<()> {
        if !self.dirty {
            return Ok(());
        }
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let text = toml::to_string_pretty(&self.day).map_err(std::io::Error::other)?;
        let tmp = path.with_extension("toml.tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(tmp, path)?;
        self.dirty = false;
        Ok(())
    }
}

/// 수식키만 누른 것 (Shift, Ctrl, Option, Cmd, Caps Lock, Fn) 은 타수로 세지 않는다.
pub fn is_modifier(code: u16) -> bool {
    crate::input::MODIFIERS.iter().any(|m| m.0 == code)
}

/// 세 자리마다 쉼표. 12340 -> "12,340".
pub fn group(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

/// 오늘 날짜 (이 맥의 시간대, `YYYY-MM-DD`).
pub fn today() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    date_string(secs + local_offset(secs))
}

/// 이 시각의 UTC 와의 차이 (초). 한국이면 32400.
#[cfg(unix)]
fn local_offset(secs: i64) -> i64 {
    let t = secs as libc::time_t;
    // SAFETY: tm 은 localtime_r 이 채우는 평범한 C 구조체이고, 두 포인터 모두 이 함수 안에서만 산다.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&t, &mut tm).is_null() { 0 } else { tm.tm_gmtoff as i64 }
    }
}

#[cfg(not(unix))]
fn local_offset(_secs: i64) -> i64 {
    0
}

/// 1970-01-01 00:00 부터의 초 -> `YYYY-MM-DD` (그레고리력).
pub fn date_string(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    // 날짜 수 -> 연/월/일 (400년 주기 계산, 3월을 한 해의 시작으로 본다)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}
