//! 맨 앞 앱에 따라 직군(책상 장비)을 고른다 (메뉴의 "직군 > 앱에 따라 자동").
//!
//! 앱은 번들 ID 로만 구분하고, 어떤 앱을 썼는지는 기록하지 않는다.
//! 대응표는 설정 파일의 `[app_jobs]` 가 먼저, 그다음 [`DEFAULTS`].

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use crate::desk::Catalog;

/// 앱이 바뀐 뒤 이만큼 머물러야 직군을 바꾼다 (Cmd+Tab 으로 스쳐 지나가는 앱은 건너뛴다).
pub const DWELL: Duration = Duration::from_millis(1500);

/// 입력이 이어지는 동안 맨 앞 앱을 다시 보는 가장 짧은 간격.
pub const CHECK_EVERY: Duration = Duration::from_millis(500);

/// 기본 대응표: (번들 ID, 직군 id). `*` 로 끝나면 앞부분이 같은 모든 앱.
pub const DEFAULTS: &[(&str, &str)] = &[
    // 개발자: 편집기, IDE, 터미널
    ("com.microsoft.VSCode", "developer"),
    ("com.microsoft.VSCodeInsiders", "developer"),
    ("com.todesktop.230313mzl4w4u92", "developer"), // Cursor
    ("com.apple.dt.Xcode", "developer"),
    ("com.jetbrains.*", "developer"),
    ("com.google.android.studio", "developer"),
    ("dev.zed.Zed", "developer"),
    ("com.sublimetext.4", "developer"),
    ("com.apple.Terminal", "developer"),
    ("com.googlecode.iterm2", "developer"),
    ("dev.warp.Warp-Stable", "developer"),
    ("com.mitchellh.ghostty", "developer"),
    ("net.kovidgoyal.kitty", "developer"),
    ("com.github.wez.wezterm", "developer"),
    // 디자이너
    ("com.figma.Desktop", "designer"),
    ("com.bohemiancoding.sketch3", "designer"),
    ("com.adobe.Photoshop", "designer"),
    ("com.adobe.illustrator", "designer"),
    ("com.adobe.InDesign", "designer"),
    // 기획자: 문서, 일정, 발표
    ("notion.id", "planner"),
    ("com.apple.iCal", "planner"),
    ("com.apple.reminders", "planner"),
    ("com.apple.iWork.Keynote", "planner"),
    ("com.microsoft.Powerpoint", "planner"),
    // 재무/총무: 표 계산
    ("com.microsoft.Excel", "finance"),
    ("com.apple.iWork.Numbers", "finance"),
    ("com.apple.calculator", "finance"),
    // 인프라
    ("com.docker.docker", "infra"),
    ("com.apple.ActivityMonitor", "infra"),
    // 보안: 암호 관리
    ("com.1password.1password", "security"),
    ("com.bitwarden.desktop", "security"),
    ("com.apple.keychainaccess", "security"),
    ("com.apple.Passwords", "security"),
];

/// 대응표 하나에서 찾는다: 번들 ID 가 그대로 같은 줄이 먼저, 없으면 `앞부분*` 가운데 가장 긴 것.
fn lookup<'a>(pairs: impl Iterator<Item = (&'a str, &'a str)> + Clone, bundle: &str) -> Option<&'a str> {
    if let Some((_, job)) = pairs.clone().find(|(k, _)| *k == bundle) {
        return Some(job);
    }
    pairs
        .filter_map(|(k, job)| k.strip_suffix('*').filter(|p| bundle.starts_with(p)).map(|p| (p.len(), job)))
        .max_by_key(|(len, _)| *len)
        .map(|(_, job)| job)
}

/// 이 앱에 대응하는 직군 id. 설정의 대응표(`user`)에 있으면 그 값을 쓰고 기본 대응표는 보지 않는다
/// (없는 직군 id 를 적으면 그 앱은 대응하지 않는 앱이 된다, [`resolve`]).
pub fn job_for<'a>(bundle: &str, user: &'a BTreeMap<String, String>) -> Option<&'a str> {
    lookup(user.iter().map(|(k, v)| (k.as_str(), v.as_str())), bundle).or_else(|| lookup(DEFAULTS.iter().copied(), bundle))
}

/// 지금 책상에 놓을 직군: 맨 앞 앱에 대응하는 직군이 목록(`catalog`)에 있으면 그것,
/// 앱을 모르거나 대응이 없으면 메뉴에서 고른 직군(`base`).
pub fn resolve(bundle: Option<&str>, user: &BTreeMap<String, String>, catalog: &Catalog, base: Option<&str>) -> Option<String> {
    bundle.and_then(|b| job_for(b, user)).filter(|j| catalog.job(j).is_some()).or(base).map(str::to_string)
}

/// 맨 앞 앱이 바뀌었는지 지켜본다. 새 앱에 [`DWELL`] 만큼 머문 뒤에야 바뀐 것으로 친다.
#[derive(Debug, Default)]
pub struct AppWatch {
    /// 지금 직군을 정한 앱.
    current: Option<String>,
    /// 방금 앞으로 나온 앱과 처음 본 시각.
    pending: Option<(String, Instant)>,
}

impl AppWatch {
    pub fn current(&self) -> Option<&str> {
        self.current.as_deref()
    }

    /// 기다리지 않고 이 앱으로 정한다 (켜는 순간, 앱 시작).
    pub fn set(&mut self, bundle: Option<String>) {
        self.current = bundle;
        self.pending = None;
    }

    /// 지금 맨 앞 앱을 알린다. 머문 시간이 지나 앱이 바뀐 것으로 정해졌으면 true.
    /// `None` (맨 앞이 이 앱 자신이거나 알 수 없음) 은 기다리던 것만 취소한다.
    pub fn observe(&mut self, bundle: Option<&str>, now: Instant) -> bool {
        let Some(b) = bundle else {
            self.pending = None;
            return false;
        };
        if self.current.as_deref() == Some(b) {
            self.pending = None;
            return false;
        }
        match &self.pending {
            Some((p, since)) if p == b => {
                if now.saturating_duration_since(*since) < DWELL {
                    return false;
                }
                self.current = Some(b.to_string());
                self.pending = None;
                true
            }
            _ => {
                self.pending = Some((b.to_string(), now));
                false
            }
        }
    }

    /// 기다리는 앱이 있으면 다시 확인할 시각 (입력이 없어도 이때 한 번 더 본다).
    pub fn deadline(&self) -> Option<Instant> {
        self.pending.as_ref().map(|(_, since)| *since + DWELL)
    }
}
