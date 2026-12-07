//! macOS 창 설정 (PLAN 5.2).
//!
//! winit 의 AlwaysOnTop 만으로는 전체화면 앱 위와 다른 Space 에서 안 보인다.
//! NSWindow 레벨을 올리고 `canJoinAllSpaces | fullScreenAuxiliary | stationary` 를 준다.

use objc2::rc::Retained;
use objc2_app_kit::{NSAccessibility as _, NSApplicationActivationOptions, NSRunningApplication, NSView, NSWindow, NSWindowCollectionBehavior, NSWorkspace};
use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use winit::window::Window;

fn ns_window(window: &Window) -> Option<objc2::rc::Retained<NSWindow>> {
    let handle = window.window_handle().ok()?;
    let RawWindowHandle::AppKit(h) = handle.as_raw() else { return None };
    // SAFETY: winit 이 살아 있는 NSView 포인터를 준다. 메인 스레드에서만 부른다.
    let view: &NSView = unsafe { h.ns_view.cast().as_ref() };
    view.window()
}

pub fn setup_overlay(window: &Window) {
    let Some(w) = ns_window(window) else {
        log::warn!("NSWindow 를 얻지 못함");
        return;
    };
    w.setLevel(objc2_app_kit::NSStatusWindowLevel);
    w.setCollectionBehavior(
        NSWindowCollectionBehavior::CanJoinAllSpaces
            | NSWindowCollectionBehavior::FullScreenAuxiliary
            | NSWindowCollectionBehavior::Stationary
            | NSWindowCollectionBehavior::IgnoresCycle,
    );
    w.setHasShadow(false);
    w.setOpaque(false);
    // 접근성 트리에서 창을 뺀다. Rectangle 같은 창 관리 앱은 맨 앞 앱에 창이 없으면
    // 화면 맨 위 창(레벨이 높은 이 창)을 대상으로 잡아 옮기고 크기를 바꿔 버린다.
    // 접근성 요소가 아니면 앱의 AXWindows/AXFocusedWindow 에 안 나오므로 건드릴 수 없다.
    w.setAccessibilityElement(false);
}

/// CGWindowID (screencapture -l 에 쓴다).
pub fn window_number(window: &Window) -> Option<isize> {
    ns_window(window).map(|w| w.windowNumber())
}

/// 지금 맨 앞 앱 (자기 자신이면 None). 캐릭터를 끌어 옮긴 뒤 포커스를 돌려주는 데 쓴다.
pub fn frontmost_app() -> Option<Retained<NSRunningApplication>> {
    let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
    let me = NSRunningApplication::currentApplication();
    (app.processIdentifier() != me.processIdentifier()).then_some(app)
}

pub fn activate(app: &NSRunningApplication) {
    app.activateWithOptions(NSApplicationActivationOptions::empty());
}

/// 시스템 설정의 "입력 모니터링" 화면을 연다.
pub fn open_input_monitoring_settings() {
    let _ = std::process::Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent")
        .spawn();
}

const LAUNCH_AGENT: &str = "dev.imkdw.typing-pet";

fn launch_agent_path() -> Option<std::path::PathBuf> {
    dirs::home_dir().map(|h| h.join("Library/LaunchAgents").join(format!("{LAUNCH_AGENT}.plist")))
}

/// .app 번들 안에서 실행 중이면 번들 경로 (로그인 항목은 번들로만 등록한다).
pub fn bundle_path() -> Option<std::path::PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let app = exe.parent()?.parent()?.parent()?;
    (app.extension().is_some_and(|e| e == "app")).then(|| app.to_path_buf())
}

/// 다음 로그인에도 그대로 남아 있을 번들 경로인지.
/// DMG 를 연 채 실행했거나(`/Volumes/`), macOS 가 격리된 앱을 임시 경로로 옮겨 띄운 경우(App Translocation)는
/// 꺼내거나 재부팅하면 경로가 사라지므로 로그인 항목으로 등록하지 않는다.
pub fn stable_bundle(app: &std::path::Path) -> bool {
    !app.starts_with("/Volumes") && !app.components().any(|c| c.as_os_str() == "AppTranslocation")
}

/// 로그인 항목을 켤 수 있는 번들 경로 (번들로 실행 중이고 [`stable_bundle`] 일 때).
pub fn login_item_bundle() -> Option<std::path::PathBuf> {
    bundle_path().filter(|p| stable_bundle(p))
}

pub fn login_item_enabled() -> bool {
    launch_agent_path().is_some_and(|p| p.exists())
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
}

const PLIST_APP_OPEN: &str = "<string>/usr/bin/open</string><string>-a</string><string>";

/// 로그인할 때 `app` 번들을 여는 LaunchAgent plist.
pub fn login_plist(app: &std::path::Path) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LAUNCH_AGENT}</string>
  <key>ProgramArguments</key>
  <array>{PLIST_APP_OPEN}{}</string></array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
"#,
        xml_escape(&app.to_string_lossy())
    )
}

/// [`login_plist`] 가 쓴 plist 에서 번들 경로를 읽는다.
pub fn login_plist_app(plist: &str) -> Option<std::path::PathBuf> {
    let rest = &plist[plist.find(PLIST_APP_OPEN)? + PLIST_APP_OPEN.len()..];
    Some(std::path::PathBuf::from(xml_unescape(&rest[..rest.find("</string>")?])))
}

/// 로그인 시 자동 실행 켜기/끄기. ~/Library/LaunchAgents 에 plist 를 두면 다음 로그인부터 실행된다.
pub fn set_login_item(on: bool) -> std::io::Result<()> {
    let Some(path) = launch_agent_path() else { return Ok(()) };
    if !on {
        if path.exists() {
            std::fs::remove_file(path)?;
        }
        return Ok(());
    }
    let app = bundle_path().ok_or_else(|| std::io::Error::other(".app 번들로 실행할 때만 켤 수 있음"))?;
    if !stable_bundle(&app) {
        return Err(std::io::Error::other(format!(
            "앱을 응용 프로그램 폴더로 옮긴 뒤 켤 수 있음 (지금 경로는 꺼내거나 재부팅하면 사라진다: {})",
            app.display()
        )));
    }
    std::fs::create_dir_all(path.parent().unwrap_or(std::path::Path::new(".")))?;
    std::fs::write(path, login_plist(&app))
}

/// `plist` 가 가리키는 번들이 없어졌으면 `app` 을 가리키는 새 plist. 남아 있거나 읽을 수 없는 plist 면 None.
pub fn repaired_login_plist(plist: &str, app: &std::path::Path) -> Option<String> {
    let old = login_plist_app(plist)?;
    (!old.exists()).then(|| login_plist(app))
}

/// 로그인 항목이 가리키는 번들이 없어졌으면 (켠 뒤에 앱을 옮긴 경우) 지금 번들 경로로 다시 쓴다.
/// 가리키는 번들이 남아 있으면 건드리지 않는다 (다른 위치의 사본을 실행해도 등록이 바뀌지 않게).
/// 고쳤으면 true.
pub fn repair_login_item() -> std::io::Result<bool> {
    let (Some(path), Some(app)) = (launch_agent_path(), login_item_bundle()) else { return Ok(false) };
    let Ok(text) = std::fs::read_to_string(&path) else { return Ok(false) };
    match repaired_login_plist(&text, &app) {
        Some(fixed) => std::fs::write(path, fixed).map(|()| true),
        None => Ok(false),
    }
}
