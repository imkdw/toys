//! 메뉴바 아이콘과 메뉴 (tray-icon + muda).

use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};

use crate::config::Config;

/// 메뉴 항목 선택 결과.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TrayAction {
    ToggleVisible,
    ToggleBreathing,
    ToggleCalm,
    ToggleKeyEcho,
    /// 오늘의 타이핑 통계 켜기/끄기.
    ToggleTypingStats,
    /// 크기 조절 틀 켜기/끄기.
    ToggleResize,
    /// `Tray::characters` 의 순번.
    Character(usize),
    /// `Tray::jobs` 의 순번 (책상 장비).
    Job(usize),
    ToggleLoginItem,
    OpenPermissionSettings,
    Quit,
}

pub struct Tray {
    _icon: TrayIcon,
    menu: Menu,
    visible: CheckMenuItem,
    breathing: CheckMenuItem,
    calm: CheckMenuItem,
    key_echo: CheckMenuItem,
    typing_stats: CheckMenuItem,
    /// 오늘의 타이핑 통계 한 줄 (누를 수 없는 표시용). 통계가 켜져 있을 때만 메뉴 위쪽에 넣는다.
    stats: MenuItem,
    stats_sep: PredefinedMenuItem,
    stats_shown: bool,
    login: CheckMenuItem,
    /// 크기 조절 틀 (켜져 있으면 체크).
    resize: CheckMenuItem,
    /// (폴더 이름, 메뉴 항목)
    characters: Vec<(String, CheckMenuItem)>,
    /// (직군 id, 메뉴 항목)
    jobs: Vec<(String, CheckMenuItem)>,
    warning: MenuItem,
    warning_shown: bool,
    ids: Vec<(tray_icon::menu::MenuId, TrayAction)>,
}

/// 메뉴바용 템플릿 아이콘 (토끼 머리 실루엣). 검정 + 알파, macOS 가 다크/라이트에 맞춰 칠한다.
fn icon() -> Icon {
    let n = 44u32;
    let mut rgba = vec![0u8; (n * n * 4) as usize];
    let inside = |x: f32, y: f32| -> f32 {
        // 머리 원
        let head = ((x - 22.0).powi(2) + (y - 29.0).powi(2)).sqrt() - 13.0;
        // 귀 두 개 (세로 타원)
        let ear = |cx: f32| (((x - cx) / 4.2).powi(2) + ((y - 11.0) / 10.0).powi(2)).sqrt() - 1.0;
        let e = ear(16.0).min(ear(28.0)) * 4.2;
        head.min(e)
    };
    for y in 0..n {
        for x in 0..n {
            // 2x2 슈퍼샘플링으로 가장자리 부드럽게
            let mut a = 0.0;
            for (dx, dy) in [(0.25, 0.25), (0.75, 0.25), (0.25, 0.75), (0.75, 0.75)] {
                if inside(x as f32 + dx, y as f32 + dy) <= 0.0 {
                    a += 0.25;
                }
            }
            let i = ((y * n + x) * 4) as usize;
            rgba[i + 3] = (a * 255.0) as u8;
        }
    }
    Icon::from_rgba(rgba, n, n).expect("아이콘")
}

fn resize_label(size: f64, on: bool) -> String {
    if on {
        format!("크기 조절 끝내기 ({size:.0} pt, Enter 완료 / Esc 취소)")
    } else {
        format!("크기 조절 ({size:.0} pt)")
    }
}

impl Tray {
    /// `characters`: (폴더 이름, 메뉴 이름) 목록, `current`: 지금 캐릭터 폴더 이름, `jobs`: (직군 id, 메뉴 이름).
    pub fn new(
        cfg: &Config,
        characters: &[(String, String)],
        current: &str,
        jobs: &[(String, String)],
        send: impl Fn(TrayAction) + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let menu = Menu::new();
        let char_menu = Submenu::new("캐릭터", characters.len() > 1);
        let mut chars = Vec::new();
        for (name, title) in characters {
            let item = CheckMenuItem::new(title, true, name == current, None);
            char_menu.append(&item).map_err(|e| e.to_string())?;
            chars.push((name.clone(), item));
        }
        let job_menu = Submenu::new("직군 (책상 장비)", !jobs.is_empty());
        let mut job_items = Vec::new();
        for (id, title) in jobs {
            let item = CheckMenuItem::new(title, true, cfg.job.as_deref() == Some(id.as_str()), None);
            job_menu.append(&item).map_err(|e| e.to_string())?;
            job_items.push((id.clone(), item));
        }
        let visible = CheckMenuItem::new("보이기", true, cfg.visible, None);
        let breathing = CheckMenuItem::new("숨쉬기", true, cfg.breathing, None);
        let calm = CheckMenuItem::new("반응 줄이기", true, cfg.calm, None);
        let key_echo = CheckMenuItem::new("입력 키 보기", true, cfg.key_echo, None);
        let typing_stats = CheckMenuItem::new("오늘의 타이핑 통계", true, cfg.typing_stats, None);
        let stats = MenuItem::new("오늘 0타", false, None);
        let stats_sep = PredefinedMenuItem::separator();
        let resize = CheckMenuItem::new(resize_label(cfg.size, false), true, false, None);
        let login = CheckMenuItem::new("로그인 시 자동 실행", crate::mac::bundle_path().is_some(), crate::mac::login_item_enabled(), None);
        let warning = MenuItem::new("⚠ 입력 모니터링 권한 필요 (설정 열기)", true, None);
        let quit = MenuItem::new("종료", true, None);
        menu.append_items(&[&char_menu, &job_menu, &visible, &breathing, &calm, &key_echo, &typing_stats, &resize, &login, &PredefinedMenuItem::separator(), &quit])
            .map_err(|e| e.to_string())?;

        let mut ids = vec![
            (visible.id().clone(), TrayAction::ToggleVisible),
            (breathing.id().clone(), TrayAction::ToggleBreathing),
            (calm.id().clone(), TrayAction::ToggleCalm),
            (key_echo.id().clone(), TrayAction::ToggleKeyEcho),
            (typing_stats.id().clone(), TrayAction::ToggleTypingStats),
            (resize.id().clone(), TrayAction::ToggleResize),
            (login.id().clone(), TrayAction::ToggleLoginItem),
            (warning.id().clone(), TrayAction::OpenPermissionSettings),
            (quit.id().clone(), TrayAction::Quit),
        ];
        for (i, (_, item)) in chars.iter().enumerate() {
            ids.push((item.id().clone(), TrayAction::Character(i)));
        }
        for (i, (_, item)) in job_items.iter().enumerate() {
            ids.push((item.id().clone(), TrayAction::Job(i)));
        }
        let map = ids.clone();
        MenuEvent::set_event_handler(Some(move |e: MenuEvent| {
            if let Some((_, a)) = map.iter().find(|(id, _)| *id == e.id) {
                send(*a);
            }
        }));

        let icon = TrayIconBuilder::new()
            .with_menu(Box::new(menu.clone()))
            .with_icon_templated(icon())
            .with_tooltip("typing-pet")
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { _icon: icon, menu, visible, breathing, calm, key_echo, typing_stats, stats, stats_sep, stats_shown: false, login, resize, characters: chars, jobs: job_items, warning, warning_shown: false, ids })
    }

    /// 순번 -> 캐릭터 폴더 이름.
    pub fn character(&self, i: usize) -> Option<&str> {
        self.characters.get(i).map(|(n, _)| n.as_str())
    }

    /// 순번 -> 직군 id.
    pub fn job(&self, i: usize) -> Option<&str> {
        self.jobs.get(i).map(|(n, _)| n.as_str())
    }

    /// 체크 표시를 지금 캐릭터에 맞춘다 (바꾸기 실패하면 이전 캐릭터로 되돌리는 데도 쓴다).
    pub fn set_character(&self, current: &str) {
        for (n, item) in &self.characters {
            item.set_checked(n == current);
        }
    }

    pub fn sync(&self, cfg: &Config, resizing: bool) {
        self.visible.set_checked(cfg.visible);
        self.breathing.set_checked(cfg.breathing);
        self.calm.set_checked(cfg.calm);
        self.key_echo.set_checked(cfg.key_echo);
        self.typing_stats.set_checked(cfg.typing_stats);
        for (id, item) in &self.jobs {
            item.set_checked(cfg.job.as_deref() == Some(id.as_str()));
        }
        self.login.set_checked(crate::mac::login_item_enabled());
        self.resize.set_checked(resizing);
        self.resize.set_text(resize_label(cfg.size, resizing));
    }

    /// 입력 모니터링 권한이 없을 때 메뉴 맨 위에 경고 표시.
    pub fn set_permission_warning(&mut self, on: bool) {
        if on && !self.warning_shown {
            let _ = self.menu.prepend(&self.warning);
            self.warning_shown = true;
        } else if !on && self.warning_shown {
            let _ = self.menu.remove(&self.warning);
            self.warning_shown = false;
        }
    }

    /// 오늘의 타이핑 통계 한 줄. `None` 이면 (통계 끔) 메뉴에서 뺀다. 권한 경고가 있으면 그 아래에 둔다.
    pub fn set_stats(&mut self, label: Option<&str>) {
        match label {
            Some(text) => {
                if self.stats.text() != text {
                    self.stats.set_text(text);
                }
                if !self.stats_shown {
                    let _ = self.menu.insert_items(&[&self.stats, &self.stats_sep], self.warning_shown as usize);
                    self.stats_shown = true;
                }
            }
            None if self.stats_shown => {
                let _ = self.menu.remove(&self.stats);
                let _ = self.menu.remove(&self.stats_sep);
                self.stats_shown = false;
            }
            None => {}
        }
    }

    pub fn action_count(&self) -> usize {
        self.ids.len()
    }
}
