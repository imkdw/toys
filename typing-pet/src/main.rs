//! typing-pet 진입점: 이벤트 루프, 창 생성, 오프스크린 렌더 CLI.
//!
//! 흐름: 입력 이벤트 -> Pet(상태 머신) -> Animator(연출) -> Frame(그릴 목록) -> Renderer

use std::sync::Arc;
use std::time::{Duration, Instant};

use typing_pet::anim::Animator;
use typing_pet::config::{self, Config, Manifest};
use typing_pet::crop::{self, Handle, Rect};
use typing_pet::input::{self, Cursor, Input};
use typing_pet::keyecho::{self, KeyEcho};
use typing_pet::pet::{Pet, PetState};
use typing_pet::render::{self, HitMap, Layout, PropHits, Renderer};
use typing_pet::stats::{self, Stats};
use typing_pet::tray::{Tray, TrayAction};
use typing_pet::{mac, trace};
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalPosition, LogicalSize};
use winit::event::{ElementState, MouseButton, MouseScrollDelta, StartCause, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::platform::macos::{ActivationPolicy, EventLoopBuilderExtMacOS, WindowAttributesExtMacOS};
use winit::window::{CursorIcon, Window, WindowId, WindowLevel};

/// 크기 조절 틀이 켜져 있는 동안의 상태.
struct Crop {
    /// 틀을 켠 순간의 자리 (Esc 로 되돌린다).
    orig: Rect,
    /// 손잡이를 잡고 끄는 중: (손잡이, 잡은 순간의 자리).
    grab: Option<(Handle, Rect)>,
    /// 커서 아래 손잡이 (커서 모양용).
    over: Option<Handle>,
    /// 마지막 클릭 시각 (두 번 누르면 끝낸다).
    last_click: Option<Instant>,
}

#[derive(Debug, Clone)]
enum AppEvent {
    Input(Input, Instant),
    Cursor(Cursor),
    Tray(TrayAction),
}

struct WindowGpu {
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    renderer: Renderer,
    hit: HitMap,
    props: PropHits,
    /// 키 말풍선이 나올 자리 (머리 가운데 x, 꼭대기 y).
    spot: Option<(f32, f32)>,
}

impl WindowGpu {
    fn new(window: Arc<Window>, m: &Manifest) -> Result<Self, String> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let surface = instance.create_surface(window.clone()).map_err(|e| e.to_string())?;
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            compatible_surface: Some(&surface),
            ..Default::default()
        }))
        .map_err(|e| format!("어댑터 없음: {e}"))?;
        let (device, queue) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default())).map_err(|e| e.to_string())?;
        let caps = surface.get_capabilities(&adapter);
        log::info!("surface formats={:?} alpha_modes={:?} present_modes={:?}", caps.formats, caps.alpha_modes, caps.present_modes);
        // 감마 공간에서 섞기 위해 sRGB 가 아닌 포맷을 고른다
        let format = caps.formats.iter().copied().find(|f| !f.is_srgb()).unwrap_or(caps.formats[0]);
        let alpha_mode = [wgpu::CompositeAlphaMode::PreMultiplied, wgpu::CompositeAlphaMode::PostMultiplied]
            .into_iter()
            .find(|m| caps.alpha_modes.contains(m))
            .ok_or_else(|| format!("투명 alpha 모드 미지원: {:?}", caps.alpha_modes))?;
        let size = window.inner_size();
        let mut config = surface
            .get_default_config(&adapter, size.width.max(1), size.height.max(1))
            .ok_or("surface 기본 설정 없음")?;
        config.format = format;
        config.alpha_mode = alpha_mode;
        config.present_mode = wgpu::PresentMode::Fifo;
        config.desired_maximum_frame_latency =
            std::env::var("TYPING_PET_FRAME_LATENCY").ok().and_then(|v| v.parse().ok()).unwrap_or(2);
        log::info!("surface format={format:?} alpha={alpha_mode:?}");
        surface.configure(&device, &config);
        let layers = render::load_layers(m);
        let hit = HitMap::new(&layers, 128);
        let props = PropHits::new(&layers, 128);
        let spot = render::head_spot(&layers);
        let mut renderer = Renderer::new(device, queue, format, layers, m.canvas);
        // 캐릭터는 창 아래쪽 정사각형 (위쪽은 키 말풍선 띠)
        renderer.prepare(size.width);
        Ok(Self { surface, config, renderer, hit, props, spot })
    }

    fn resize(&mut self, w: u32, h: u32) {
        if w == 0 || h == 0 {
            return;
        }
        self.config.width = w;
        self.config.height = h;
        self.surface.configure(&self.renderer.device, &self.config);
        // 텍스처는 크기 조절이 멈춘 뒤 App::settle 에서 다시 만든다 (그동안은 기존 텍스처를 늘려 그린다)
    }
}

struct App {
    cfg: Config,
    manifest: Manifest,
    pet: Pet,
    anim: Animator,
    /// 입력 키 보기 말풍선.
    keys: KeyEcho,
    window: Option<Arc<Window>>,
    gpu: Option<WindowGpu>,
    tray: Option<Tray>,
    proxy: EventLoopProxy<AppEvent>,
    /// 커서가 캐릭터 위에 있어서 창이 클릭을 받는 중.
    hover: bool,
    /// 캐릭터를 끌어 옮기는 중 (왼쪽 버튼을 뗄 때까지).
    dragging: bool,
    /// 마지막 커서 위치 (창 안 0~1). 책상 소품을 눌렀는지 볼 때 쓴다.
    cursor_uv: (f64, f64),
    /// 캐릭터를 누른 순간의 창 위치. 뗄 때 거의 안 움직였으면 끌기가 아니라 클릭으로 본다.
    press_pos: Option<winit::dpi::PhysicalPosition<i32>>,
    /// 끌기 전에 맨 앞에 있던 앱. 끌고 나면 포커스를 돌려준다.
    prev_app: Option<objc2::rc::Retained<objc2_app_kit::NSRunningApplication>>,
    tap_ok: bool,
    next_tap_retry: Option<Instant>,
    redraw_at: Option<Instant>,
    last_frame: Option<Instant>,
    frames: u64,
    /// 크기 조절이 멈췄다고 보는 시각. 이때 텍스처를 새 크기로 만들고 설정을 저장한다.
    settle_at: Option<Instant>,
    /// 벤치마크: 이 시각까지 계속 그린다 (TYPING_PET_BENCH=초).
    bench_until: Option<Instant>,
    /// 크기 조절 틀 (메뉴의 "크기 조절").
    crop: Option<Crop>,
    /// 오늘의 타이핑 통계 (꺼져 있으면 비어 있는 채로 둔다).
    stats: Stats,
    /// 메뉴의 통계 한 줄을 고칠 시각 (키마다 고치지 않고 1초에 한 번).
    stats_label_at: Option<Instant>,
    /// 통계를 디스크에 쓸 시각 (바뀐 뒤 1분에 한 번, 그리고 종료할 때).
    stats_save_at: Option<Instant>,
}

impl App {
    fn new(mut cfg: Config, mut manifest: Manifest, proxy: EventLoopProxy<AppEvent>) -> Self {
        let now = Instant::now();
        // 목록에서 빠진 직군 (예: 학생) 을 고른 설정이면 기본 직군으로 바꿔 저장
        if manifest.catalog.fix_job(&mut cfg.job, typing_pet::config::DEFAULT_JOB) {
            log::info!("없는 직군이라 {} 로 바꿈", typing_pet::config::DEFAULT_JOB);
            if let Err(e) = cfg.save() {
                log::warn!("설정 저장 실패: {e}");
            }
        }
        manifest.job = cfg.job.clone();
        let mut pet = Pet::new(manifest.timing.clone(), manifest.keys.clone(), now);
        let mut anim = Animator::new(&manifest, typing_pet::anim::REF_SIZE_PT, now);
        anim.breathing = cfg.breathing;
        anim.cue_behaviors = !cfg.calm;
        seed(&mut pet, &mut anim, now);
        let stats = if cfg.typing_stats { Stats::new(Stats::path().and_then(|p| Stats::load(&p)), &stats::today()) } else { Stats::default() };
        Self {
            cfg,
            manifest,
            pet,
            anim,
            keys: KeyEcho::default(),
            window: None,
            gpu: None,
            tray: None,
            proxy,
            hover: false,
            dragging: false,
            cursor_uv: (-1.0, -1.0),
            press_pos: None,
            prev_app: None,
            tap_ok: false,
            next_tap_retry: None,
            redraw_at: None,
            last_frame: None,
            frames: 0,
            settle_at: None,
            crop: None,
            stats,
            stats_label_at: None,
            stats_save_at: None,
            bench_until: std::env::var("TYPING_PET_BENCH")
                .ok()
                .and_then(|v| v.parse::<f64>().ok())
                .map(|s| Instant::now() + Duration::from_secs_f64(s + 1.0)),
        }
    }

    fn start_tap(&mut self) {
        // 권한이 없어도 탭 생성은 성공하지만 이벤트가 오지 않는다. 권한부터 확인하고, 생길 때까지 3초마다 다시 본다
        if !input::has_listen_permission() {
            log::warn!("입력 모니터링 권한 없음 (메뉴바에 경고 표시, 권한이 생기면 자동으로 시작)");
            self.tap_ok = false;
            self.next_tap_retry = Some(Instant::now() + Duration::from_secs(3));
            if let Some(t) = &mut self.tray {
                t.set_permission_warning(true);
            }
            return;
        }
        let proxy = self.proxy.clone();
        let proxy_c = self.proxy.clone();
        let throttle = Duration::from_millis(self.manifest.timing.mouse_throttle_ms);
        match input::spawn(
            throttle,
            move |i, at| {
                let _ = proxy.send_event(AppEvent::Input(i, at));
            },
            move |c| {
                let _ = proxy_c.send_event(AppEvent::Cursor(c));
            },
        ) {
            Ok(()) => {
                log::info!("입력 감지 시작");
                self.tap_ok = true;
                self.next_tap_retry = None;
            }
            Err(e) => {
                log::warn!("{e}");
                self.tap_ok = false;
                self.next_tap_retry = Some(Instant::now() + Duration::from_secs(3));
            }
        }
        if let Some(t) = &mut self.tray {
            t.set_permission_warning(!self.tap_ok);
        }
    }

    /// 메뉴의 통계 한 줄을 지금 값으로 (꺼져 있으면 뺀다).
    fn show_stats(&mut self) {
        self.stats_label_at = None;
        let label = self.cfg.typing_stats.then(|| self.stats.label());
        if let Some(t) = &mut self.tray {
            t.set_stats(label.as_deref());
        }
    }

    /// 통계를 디스크에 쓴다 (바뀐 것이 있을 때만).
    fn save_stats(&mut self) {
        self.stats_save_at = None;
        if !self.cfg.typing_stats {
            return;
        }
        if let Some(path) = Stats::path() {
            if let Err(e) = self.stats.save(&path) {
                log::warn!("타이핑 통계 저장 실패: {e}");
            }
        }
    }

    /// 통계 켜기/끄기. 끄면 세던 값과 파일을 지운다.
    fn set_typing_stats(&mut self, on: bool) {
        self.cfg.typing_stats = on;
        self.stats_save_at = None;
        if on {
            self.stats = Stats::new(Stats::path().and_then(|p| Stats::load(&p)), &stats::today());
        } else {
            self.stats = Stats::default();
            if let Some(path) = Stats::path().filter(|p| p.exists()) {
                if let Err(e) = std::fs::remove_file(&path) {
                    log::warn!("타이핑 통계 파일 삭제 실패: {e}");
                }
            }
        }
        self.show_stats();
        self.save();
    }

    /// 캐릭터 위에 더하는 키 말풍선 띠 높이 (pt). 입력 키 보기가 꺼져 있으면 0.
    fn pad(&self) -> f64 {
        if self.cfg.key_echo { (self.cfg.size * keyecho::BAND).round() } else { 0.0 }
    }

    fn create_window(&mut self, el: &ActiveEventLoop) {
        let size = self.cfg.size;
        // 저장 위치/초기 위치는 캐릭터 정사각형의 좌상단. 창은 그 위로 띠만큼 더 크다
        let pos = self.initial_position(el, size);
        let pad = self.pad();
        let attrs = Window::default_attributes()
            .with_title("typing-pet")
            .with_transparent(true)
            .with_decorations(false)
            .with_resizable(false)
            .with_inner_size(LogicalSize::new(size, size + pad))
            .with_position(LogicalPosition::new(pos.x, pos.y - pad))
            .with_window_level(WindowLevel::AlwaysOnTop)
            .with_has_shadow(false)
            .with_visible(self.cfg.visible);
        let window = Arc::new(el.create_window(attrs).expect("창 생성 실패"));
        mac::setup_overlay(&window);
        let _ = window.set_cursor_hittest(false);
        log::info!("창 번호 {:?}", mac::window_number(&window));
        match WindowGpu::new(window.clone(), &self.manifest) {
            Ok(g) => {
                if let Some((x, top)) = g.spot {
                    self.keys.set_spot(x, top);
                }
                self.gpu = Some(g);
            }
            Err(e) => {
                log::error!("렌더러 초기화 실패: {e}");
                el.exit();
            }
        }
        self.window = Some(window);
    }

    /// 저장된 위치가 지금 연결된 화면 밖이면 주 화면 우하단.
    fn initial_position(&self, el: &ActiveEventLoop, size: f64) -> LogicalPosition<f64> {
        let rects: Vec<(f64, f64, f64, f64)> = el
            .available_monitors()
            .map(|m| {
                let s = m.scale_factor();
                let p = m.position().to_logical::<f64>(s);
                let z = m.size().to_logical::<f64>(s);
                (p.x, p.y, z.width, z.height)
            })
            .collect();
        if let Some((x, y)) = self.cfg.position {
            // 창의 절반 이상이 어떤 화면 안에 있으면 그대로 쓴다
            let visible = rects.iter().any(|(rx, ry, rw, rh)| {
                let ix = (x + size).min(rx + rw) - x.max(*rx);
                let iy = (y + size).min(ry + rh) - y.max(*ry);
                ix > size * 0.5 && iy > size * 0.5
            });
            if visible {
                return LogicalPosition::new(x, y);
            }
            log::info!("저장된 위치 ({x}, {y}) 가 화면 밖이라 우하단으로 옮김");
        }
        let (px, py, pw, ph) = el
            .primary_monitor()
            .map(|m| {
                let s = m.scale_factor();
                let p = m.position().to_logical::<f64>(s);
                let z = m.size().to_logical::<f64>(s);
                (p.x, p.y, z.width, z.height)
            })
            .or_else(|| rects.first().copied())
            .unwrap_or((0.0, 0.0, 1440.0, 900.0));
        LogicalPosition::new(px + pw - size - 24.0, py + ph - size - 96.0)
    }

    /// 상태 반영: 바뀐 게 있으면 연출에 넘기고 다시 그리기 요청.
    fn sync(&mut self, now: Instant) {
        self.pet.advance(now);
        let st = self.pet.state(now);
        let events = self.pet.drain_events();
        if st != self.anim.state() || !events.is_empty() {
            trace::event(now, "state", || state_json(&st, self.pet.score(now)));
            self.anim.update(st, &events, now);
            // behavior 는 이름만 남긴다 (cue 이름도 키 값이 아니라 enter/backspace 같은 종류뿐)
            for name in self.anim.drain_started() {
                trace::event(now, "behavior", || serde_json::json!({ "name": name }));
            }
            self.request_redraw();
        }
    }

    /// 커서가 캐릭터(불투명한 곳) 위에 있을 때만 창이 클릭을 받게 한다. 나머지는 뒤 앱으로 그대로 간다.
    fn on_cursor(&mut self, c: Cursor) {
        match c {
            Cursor::Up => {
                if let Some(c) = &mut self.crop {
                    if c.grab.take().is_some() {
                        self.save();
                        return;
                    }
                }
                if self.dragging {
                    self.dragging = false;
                    let moved = match (self.press_pos.take(), self.window.as_ref().and_then(|w| w.outer_position().ok())) {
                        (Some(a), Some(b)) => (a.x - b.x).abs().max((a.y - b.y).abs()),
                        _ => i32::MAX,
                    };
                    // 크기 조절 중에는 두 번 누르면 끝낸다
                    if let Some(c) = &mut self.crop {
                        let now = Instant::now();
                        let double = moved <= 3 && c.last_click.is_some_and(|t| now.duration_since(t) < Duration::from_millis(450));
                        c.last_click = (moved <= 3).then_some(now);
                        self.save();
                        if double {
                            self.set_crop(false);
                        }
                        return;
                    }
                    self.save();
                    if let Some(app) = self.prev_app.take() {
                        mac::activate(&app);
                    }
                }
            }
            Cursor::Move(x, y) => {
                if self.crop.is_some() {
                    self.crop_cursor(x, y);
                    return;
                }
                if self.dragging {
                    return;
                }
                let pad = self.pad();
                let uv = match &self.window {
                    Some(w) if self.cfg.visible => w.outer_position().ok().map(|p| {
                        let p = p.to_logical::<f64>(w.scale_factor());
                        ((x - p.x) / self.cfg.size, (y - p.y - pad) / self.cfg.size)
                    }),
                    _ => None,
                };
                self.cursor_uv = uv.unwrap_or((-1.0, -1.0));
                let over = match (uv, &self.gpu) {
                    (Some(uv), Some(g)) => g.hit.hit(uv.0, uv.1) || self.prop_at(uv).is_some(),
                    _ => false,
                };
                if over != self.hover {
                    self.hover = over;
                    if over {
                        self.prev_app = mac::frontmost_app();
                    }
                    if let Some(w) = &self.window {
                        let _ = w.set_cursor_hittest(over);
                    }
                }
            }
        }
    }

    /// 커서 아래 책상 소품 (지금 놓인 것 중에서).
    fn prop_at(&self, uv: (f64, f64)) -> Option<String> {
        let g = self.gpu.as_ref()?;
        g.props.at(self.anim.items().iter().map(|p| p.id.as_str()), uv.0, uv.1).map(str::to_string)
    }

    fn request_redraw(&self) {
        if let Some(w) = &self.window {
            w.request_redraw();
        }
    }

    fn redraw(&mut self) {
        let now = Instant::now();
        self.sync(now);
        let Some(gpu) = &mut self.gpu else { return };
        let frame = self.anim.frame(now);
        let keys = if self.cfg.key_echo { self.keys.sprites(now) } else { Vec::new() };
        let layout = Layout { w: gpu.config.width, h: gpu.config.height };
        let t_acq = Instant::now();
        let tex = match gpu.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(t) | wgpu::CurrentSurfaceTexture::Suboptimal(t) => t,
            other => {
                log::debug!("surface 텍스처 없음: {other:?}");
                gpu.surface.configure(&gpu.renderer.device, &gpu.config);
                self.request_redraw();
                return;
            }
        };
        let acquired = Instant::now();
        let view = tex.texture.create_view(&Default::default());
        gpu.renderer.draw_scene(&frame, &keys, Some(layout), &view);
        let drawn = Instant::now();
        if let Some(w) = &self.window {
            w.pre_present_notify();
        }
        gpu.renderer.queue.present(tex);
        let done = Instant::now();
        let gap = self.last_frame.map(|t| now.saturating_duration_since(t).as_micros() as u64);
        trace::event(now, "frame", || {
            serde_json::json!({
                "n": self.frames,
                "draw_us": done.saturating_duration_since(now).as_micros() as u64,
                "acquire_us": acquired.saturating_duration_since(t_acq).as_micros() as u64,
                "encode_us": drawn.saturating_duration_since(acquired).as_micros() as u64,
                "gap_us": gap,
                "animating": self.anim.animating(now),
                "layers": frame.layer_names(),
            })
        });
        self.frames += 1;
        self.last_frame = Some(now);
        if std::env::var_os("TYPING_PET_BENCH_LOOP").is_some() && self.bench_until.is_some() && self.frames > 5 {
            // 실험: winit 의 다시 그리기 요청을 거치지 않고 연속으로 그림
            let end = self.bench_until.unwrap_or(now);
            while Instant::now() < end {
                let t = Instant::now();
                let gpu = self.gpu.as_mut().unwrap();
                // TYPING_PET_BENCH_EMPTY: 지우기만 하는 기준 측정 (시스템이 줄 수 있는 프레임 간격)
                let frame = if std::env::var_os("TYPING_PET_BENCH_EMPTY").is_some() { Default::default() } else { self.anim.frame(t) };
                if let wgpu::CurrentSurfaceTexture::Success(tex) | wgpu::CurrentSurfaceTexture::Suboptimal(tex) = gpu.surface.get_current_texture() {
                    let view = tex.texture.create_view(&Default::default());
                    gpu.renderer.draw(&frame, &view);
                    gpu.renderer.queue.present(tex);
                }
                let gap = self.last_frame.map(|l| t.saturating_duration_since(l).as_micros() as u64);
                trace::event(t, "frame", || serde_json::json!({"gap_us": gap, "draw_us": t.elapsed().as_micros() as u64}));
                self.last_frame = Some(t);
            }
            trace::flush();
            std::process::exit(0);
        }
        if let Some(t) = self.bench_until {
            if now >= t {
                trace::flush();
                std::process::exit(0);
            }
            self.request_redraw();
            return;
        }
        if self.anim.animating(now) || self.keys.animating(now) {
            // 연출 중에는 vsync 에 맞춰 계속 그린다
            self.request_redraw();
        } else {
            self.last_frame = None;
        }
    }

    fn on_tray(&mut self, el: &ActiveEventLoop, a: TrayAction) {
        match a {
            TrayAction::ToggleVisible => {
                if self.cfg.visible {
                    self.set_crop(false);
                }
                self.cfg.visible = !self.cfg.visible;
                if let Some(w) = &self.window {
                    w.set_visible(self.cfg.visible);
                    self.keys.clear();
                    if !self.cfg.visible && self.hover {
                        self.hover = false;
                        let _ = w.set_cursor_hittest(false);
                    }
                }
                self.save();
            }
            TrayAction::ToggleCalm => {
                self.cfg.calm = !self.cfg.calm;
                self.anim.cue_behaviors = !self.cfg.calm;
                self.save();
            }
            TrayAction::ToggleKeyEcho => self.set_key_echo(!self.cfg.key_echo),
            TrayAction::ToggleTypingStats => self.set_typing_stats(!self.cfg.typing_stats),
            TrayAction::ToggleBreathing => {
                self.cfg.breathing = !self.cfg.breathing;
                self.anim.breathing = self.cfg.breathing;
                self.request_redraw();
                self.save();
            }
            TrayAction::ToggleResize => self.set_crop(self.crop.is_none()),
            TrayAction::Job(i) => {
                let job = self.tray.as_ref().and_then(|t| t.job(i)).map(str::to_string);
                self.cfg.job = job;
                self.manifest.job = self.cfg.job.clone();
                self.anim.set_job(self.cfg.job.as_deref());
                self.request_redraw();
                self.save();
            }
            TrayAction::Character(i) => {
                if let Some(name) = self.tray.as_ref().and_then(|t| t.character(i)).map(str::to_string) {
                    self.switch_character(&name);
                }
            }
            TrayAction::ToggleLoginItem => {
                if let Err(e) = mac::set_login_item(!mac::login_item_enabled()) {
                    log::warn!("로그인 항목 변경 실패: {e}");
                }
            }
            TrayAction::OpenPermissionSettings => mac::open_input_monitoring_settings(),
            TrayAction::Quit => {
                self.save();
                self.save_stats();
                el.exit();
            }
        }
        self.sync_tray();
    }

    fn sync_tray(&self) {
        if let Some(t) = &self.tray {
            t.sync(&self.cfg, self.crop.is_some());
        }
    }

    /// 지금 캐릭터의 폴더 이름 (manifest 의 name 이 아니라 characters/ 아래 폴더).
    fn manifest_folder(&self) -> String {
        self.manifest.dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
    }

    /// 다른 캐릭터로 바꾼다. 상태 머신/연출은 새로 시작하고 창 위치/크기는 그대로 둔다.
    fn switch_character(&mut self, name: &str) {
        if name == self.manifest_folder() {
            return;
        }
        let m = match Manifest::load(Some(name)) {
            Ok(mut m) => {
                m.job = self.cfg.job.clone();
                m
            }
            Err(e) => {
                log::warn!("캐릭터 {name} 로딩 실패: {e}");
                if let Some(t) = &self.tray {
                    t.set_character(&self.manifest_folder());
                }
                return;
            }
        };
        let now = Instant::now();
        if let Some(g) = &mut self.gpu {
            let layers = render::load_layers(&m);
            g.spot = render::head_spot(&layers);
            if let Some((x, top)) = g.spot {
                self.keys.set_spot(x, top);
            }
            self.keys.clear();
            g.hit = HitMap::new(&layers, 128);
            g.props = PropHits::new(&layers, 128);
            g.renderer.set_layers(layers, m.canvas);
        }
        self.pet = Pet::new(m.timing.clone(), m.keys.clone(), now);
        self.anim = Animator::new(&m, typing_pet::anim::REF_SIZE_PT, now);
        self.anim.breathing = self.cfg.breathing;
        self.anim.cue_behaviors = !self.cfg.calm;
        seed(&mut self.pet, &mut self.anim, now);
        log::info!("캐릭터 {} ({}), 레이어 {}개", m.name, m.dir.display(), m.layers.len());
        self.manifest = m;
        self.cfg.character = Some(name.to_string());
        if let Some(t) = &self.tray {
            t.set_character(name);
        }
        self.save();
        self.request_redraw();
    }

    /// 크기를 바꾼다. 아래 가운데를 기준으로 커지고 작아진다 (책상에 앉은 채로).
    fn set_size(&mut self, s: f64) {
        let s = config::clamp_size(s);
        let old = self.cfg.size;
        if (s - old).abs() < 0.5 {
            return;
        }
        let Some(r) = self.rect() else { return };
        self.set_rect(Rect { x: r.x + (old - s) / 2.0, y: r.y + (old - s), s });
    }

    /// 지금 캐릭터 정사각형 자리 (화면 pt). 창은 그 위로 띠만큼 더 크다.
    fn rect(&self) -> Option<Rect> {
        let w = self.window.as_ref()?;
        let p = w.outer_position().ok()?.to_logical::<f64>(w.scale_factor());
        Some(Rect { x: p.x, y: p.y + self.pad(), s: self.cfg.size })
    }

    /// 캐릭터 정사각형을 이 자리/크기로 (창은 띠만큼 위에 둔다).
    fn set_rect(&mut self, r: Rect) {
        let s = config::clamp_size(r.s);
        if self.rect().is_some_and(|o| (o.s - s).abs() < 0.5 && (o.x - r.x).abs() < 0.5 && (o.y - r.y).abs() < 0.5) {
            return;
        }
        self.cfg.size = s;
        self.anim.set_size_pt(self.manifest.canvas, s as f32);
        let pad = self.pad();
        if let Some(w) = &self.window {
            w.set_outer_position(LogicalPosition::new(r.x, r.y - pad));
            let _ = w.request_inner_size(LogicalSize::new(s, s + pad));
            self.cfg.position = Some((r.x, r.y));
        }
        self.settle_at = Some(Instant::now() + Duration::from_millis(300));
        self.sync_tray();
        self.request_redraw();
    }

    /// 크기 조절 틀 켜기/끄기. 켜져 있는 동안 창 전체가 클릭을 받고 틀과 손잡이를 그린다.
    fn set_crop(&mut self, on: bool) {
        if on == self.crop.is_some() {
            return;
        }
        let Some(w) = self.window.clone() else { return };
        if on {
            let Some(orig) = self.rect() else { return };
            if !self.cfg.visible {
                self.cfg.visible = true;
                w.set_visible(true);
            }
            self.crop = Some(Crop { orig, grab: None, over: None, last_click: None });
            if !self.hover {
                self.prev_app = mac::frontmost_app();
            }
            self.hover = true;
            let _ = w.set_cursor_hittest(true);
        } else {
            self.crop = None;
            self.hover = false;
            let _ = w.set_cursor_hittest(false);
            w.set_cursor(CursorIcon::Default);
            self.save();
            if let Some(app) = self.prev_app.take() {
                mac::activate(&app);
            }
        }
        if let Some(g) = &mut self.gpu {
            g.renderer.set_crop(on.then_some(w.scale_factor() as f32));
        }
        self.sync_tray();
        self.request_redraw();
    }

    /// 크기 조절 취소: 틀을 켜기 전 자리/크기로 되돌리고 끈다.
    fn cancel_crop(&mut self) {
        if let Some(orig) = self.crop.as_ref().map(|c| c.orig) {
            self.set_rect(orig);
            self.set_crop(false);
        }
    }

    /// 크기 조절 중 커서 이동 (화면 pt): 손잡이를 잡고 있으면 크기를 바꾸고, 아니면 커서 모양만.
    fn crop_cursor(&mut self, x: f64, y: f64) {
        let Some(c) = &self.crop else { return };
        if let Some((h, start)) = c.grab {
            self.set_rect(crop::drag_rect(start, h, (x, y)));
            return;
        }
        if self.dragging {
            return;
        }
        let Some(r) = self.rect() else { return };
        let over = crop::handle_at(x - r.x, y - r.y, r.s);
        if let (Some(c), Some(w)) = (&mut self.crop, &self.window) {
            if c.over != over {
                c.over = over;
                w.set_cursor(match over {
                    Some((-1, -1) | (1, 1)) => CursorIcon::NwseResize,
                    Some((1, -1) | (-1, 1)) => CursorIcon::NeswResize,
                    Some((_, 0)) if over != Some((0, 0)) => CursorIcon::EwResize,
                    Some((0, _)) if over != Some((0, 0)) => CursorIcon::NsResize,
                    _ => CursorIcon::Move,
                });
            }
        }
    }

    /// 입력 키 보기 켜기/끄기. 캐릭터는 제자리에 두고 창만 위로 늘리거나 줄인다.
    fn set_key_echo(&mut self, on: bool) {
        if on == self.cfg.key_echo {
            return;
        }
        let old_pad = self.pad();
        self.cfg.key_echo = on;
        let pad = self.pad();
        self.keys.clear();
        // 우리가 바꾸는 크기라 바깥 변경으로 보고 되돌리지 않게 먼저 표시
        self.settle_at = Some(Instant::now() + Duration::from_millis(300));
        if let Some(w) = &self.window {
            if let Ok(p) = w.outer_position() {
                let p = p.to_logical::<f64>(w.scale_factor());
                w.set_outer_position(LogicalPosition::new(p.x, p.y + old_pad - pad));
            }
            let _ = w.request_inner_size(LogicalSize::new(self.cfg.size, self.cfg.size + pad));
        }
        self.request_redraw();
    }

    /// 크기 조절이 끝났으면 텍스처를 새 픽셀 크기로 만들고 저장.
    fn settle(&mut self) {
        self.settle_at = None;
        if let (Some(w), Some(g)) = (&self.window, &mut self.gpu) {
            let z = w.inner_size();
            g.renderer.prepare(z.width);
        }
        self.save();
        self.request_redraw();
    }

    fn save(&self) {
        if let Err(e) = self.cfg.save() {
            log::warn!("설정 저장 실패: {e}");
        }
    }

    fn schedule(&mut self, el: &ActiveEventLoop) {
        let now = Instant::now();
        self.redraw_at = [self.anim.next_redraw(now), if self.cfg.key_echo { self.keys.next_redraw(now) } else { None }].into_iter().flatten().min();
        let wake = [self.pet.next_deadline(now), self.redraw_at, self.next_tap_retry, self.settle_at, self.stats_label_at, self.stats_save_at].into_iter().flatten().min();
        el.set_control_flow(match wake {
            Some(t) => ControlFlow::WaitUntil(t),
            None => ControlFlow::Wait,
        });
    }
}

/// 행동 무작위(ambient 간격, chance)를 실행마다 다르게.
fn seed(pet: &mut Pet, anim: &mut Animator, now: Instant) {
    let s = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(1);
    pet.reseed(s, now);
    anim.reseed(s.rotate_left(17));
}

fn state_json(st: &PetState, score: f64) -> serde_json::Value {
    let mut v = serde_json::to_value(st).unwrap_or_default();
    v["score"] = serde_json::json!((score * 100.0).round() / 100.0);
    v
}

impl ApplicationHandler<AppEvent> for App {
    fn new_events(&mut self, el: &ActiveEventLoop, cause: StartCause) {
        if matches!(cause, StartCause::Init) {
            let proxy = self.proxy.clone();
            let chars = Manifest::available();
            let jobs: Vec<(String, String)> = self.manifest.catalog.jobs.iter().map(|j| (j.id.clone(), j.title.clone())).collect();
            match Tray::new(&self.cfg, &chars, &self.manifest_folder(), &jobs, move |a| {
                let _ = proxy.send_event(AppEvent::Tray(a));
            }) {
                Ok(t) => self.tray = Some(t),
                Err(e) => log::warn!("메뉴바 아이콘 생성 실패: {e}"),
            }
            self.show_stats();
            if !input::has_listen_permission() {
                log::warn!("입력 모니터링 권한 없음. 권한 요청");
                input::request_listen_permission();
            }
            if std::env::var_os("TYPING_PET_NO_INPUT").is_some() {
                log::info!("TYPING_PET_NO_INPUT: 입력 감지 끔 (CPU 측정용)");
            } else {
                self.start_tap();
            }
            if self.window.is_none() {
                self.create_window(el);
            }
        }
        if let StartCause::ResumeTimeReached { .. } = cause {
            let now = Instant::now();
            if self.next_tap_retry.is_some_and(|t| t <= now) {
                self.start_tap();
            }
            if self.redraw_at.is_some_and(|t| t <= now) {
                self.request_redraw();
            }
            if self.settle_at.is_some_and(|t| t <= now) {
                self.settle();
            }
            if self.stats_label_at.is_some_and(|t| t <= now) {
                self.show_stats();
            }
            if self.stats_save_at.is_some_and(|t| t <= now) {
                self.save_stats();
            }
        }
    }

    fn resumed(&mut self, _el: &ActiveEventLoop) {}

    fn user_event(&mut self, el: &ActiveEventLoop, event: AppEvent) {
        match event {
            AppEvent::Input(i, at) => {
                trace::event(at, "input", || serde_json::json!({ "input": i }));
                self.pet.on_input(i, at);
                // 타이핑 통계: 횟수만 센다. 메뉴 글자와 파일은 조금 뒤에 모아서 고친다
                if self.cfg.typing_stats && self.stats.on_input(i, &stats::today(), at) {
                    let now = Instant::now();
                    self.stats_label_at.get_or_insert(now + Duration::from_secs(1));
                    self.stats_save_at.get_or_insert(now + Duration::from_secs(60));
                }
                // 크기 조절 중: Enter 완료, Esc 취소
                if let (Input::Key(code), true) = (i, self.crop.is_some()) {
                    match code {
                        36 | 76 => self.set_crop(false),
                        53 => self.cancel_crop(),
                        _ => {}
                    }
                }
                // 키 이름은 화면에 잠깐 그릴 뿐 남기지 않는다
                if let (Input::Key(code), true, true) = (i, self.cfg.key_echo, self.cfg.visible) {
                    if self.keys.push(code, at) {
                        self.request_redraw();
                    }
                }
                self.sync(Instant::now());
            }
            AppEvent::Cursor(c) => self.on_cursor(c),
            AppEvent::Tray(a) => self.on_tray(el, a),
        }
    }

    fn window_event(&mut self, el: &ActiveEventLoop, _id: WindowId, event: WindowEvent) {
        match event {
            WindowEvent::CloseRequested => {
                self.save();
                self.save_stats();
                el.exit();
            }
            WindowEvent::RedrawRequested => self.redraw(),
            WindowEvent::Resized(size) => {
                // 우리가 바꾼 게 아닌데 크기가 달라졌으면 (창 관리 앱 등) 원래 크기로 되돌린다
                if let Some(w) = &self.window {
                    let z = size.to_logical::<f64>(w.scale_factor());
                    let h = self.cfg.size + self.pad();
                    if self.settle_at.is_none() && ((z.width - self.cfg.size).abs() > 1.0 || (z.height - h).abs() > 1.0) {
                        log::info!("바깥에서 창 크기가 {}x{} 로 바뀌어 {}x{h} 로 되돌림", z.width, z.height, self.cfg.size);
                        let _ = w.request_inner_size(LogicalSize::new(self.cfg.size, h));
                    }
                }
                if let Some(g) = &mut self.gpu {
                    g.resize(size.width, size.height);
                }
                if self.settle_at.is_none() {
                    // 크기 조절 중이 아니면 (배율 변경 등) 바로 텍스처를 맞춘다
                    self.settle_at = Some(Instant::now());
                }
                self.request_redraw();
            }
            WindowEvent::ScaleFactorChanged { .. } => {
                // 배율이 바뀌면 Resized 가 뒤따라 오고, 그때 텍스처를 새 픽셀 크기로 다시 만든다
                self.request_redraw();
            }
            WindowEvent::Moved(pos) => {
                if let Some(w) = &self.window {
                    let p = pos.to_logical::<f64>(w.scale_factor());
                    self.cfg.position = Some((p.x, p.y + self.pad()));
                }
            }
            // 크기 조절 중: 손잡이를 누르면 잡고, 틀 안을 누르면 옮긴다
            WindowEvent::MouseInput { state: ElementState::Pressed, button: MouseButton::Left, .. } if self.crop.is_some() => {
                let Some(w) = self.window.clone() else { return };
                let h = self.crop.as_ref().and_then(|c| c.over).filter(|h| *h != (0, 0));
                match (h, self.rect()) {
                    (Some(h), Some(r)) => {
                        if let Some(c) = &mut self.crop {
                            c.grab = Some((h, r));
                            c.last_click = None;
                        }
                    }
                    _ => {
                        self.dragging = true;
                        self.press_pos = w.outer_position().ok();
                        let _ = w.drag_window();
                    }
                }
            }
            WindowEvent::MouseInput { state: ElementState::Released, button: MouseButton::Left, .. } if self.crop.as_ref().is_some_and(|c| c.grab.is_some()) => {
                if let Some(c) = &mut self.crop {
                    c.grab = None;
                }
                self.save();
            }
            WindowEvent::MouseInput { state: ElementState::Pressed, button: MouseButton::Left, .. } if self.hover => {
                // 책상 소품을 누르면 소품이 반응하고 캐릭터가 알아챈다 (끌기 대신)
                if let Some(id) = self.prop_at(self.cursor_uv) {
                    let now = Instant::now();
                    if self.anim.tap(&id, now) {
                        trace::event(now, "prop", || serde_json::json!({ "id": id }));
                        for name in self.anim.drain_started() {
                            trace::event(now, "behavior", || serde_json::json!({ "name": name }));
                        }
                        self.request_redraw();
                    }
                    return;
                }
                if let Some(w) = &self.window {
                    self.dragging = true;
                    self.press_pos = w.outer_position().ok();
                    let _ = w.drag_window();
                }
            }
            // 캐릭터 위에서 스크롤: 위로 굴리면 커지고 아래로 굴리면 작아진다
            WindowEvent::MouseWheel { delta, .. } if self.hover && !self.dragging => {
                let k = match delta {
                    MouseScrollDelta::LineDelta(_, y) => 1.08f64.powf(y as f64),
                    MouseScrollDelta::PixelDelta(p) => (p.y / 300.0).exp(),
                };
                self.set_size(self.cfg.size * k);
            }
            // 트랙패드 핀치
            WindowEvent::PinchGesture { delta, .. } if self.hover && !self.dragging => {
                self.set_size(self.cfg.size * (1.0 + delta));
            }
            _ => {}
        }
    }

    fn about_to_wait(&mut self, el: &ActiveEventLoop) {
        self.sync(Instant::now());
        if self.settle_at.is_some_and(|t| t <= Instant::now()) {
            self.settle();
        }
        self.schedule(el);
    }

    fn exiting(&mut self, _el: &ActiveEventLoop) {
        trace::flush();
    }
}

/// `--check <캐릭터 폴더>`: 캐릭터 고유 행동 규칙 (계획 5.2). `_` 로 시작하는 폴더는 manifest 검사만.
fn cli_check(args: &[String]) -> Option<i32> {
    let i = args.iter().position(|a| a == "--check")?;
    let Some(dir) = args.get(i + 1) else {
        eprintln!("--check <캐릭터 폴더>");
        return Some(2);
    };
    let path = std::path::Path::new(dir);
    let m = match Manifest::load_dir(path) {
        Ok(m) => m,
        Err(e) => {
            eprintln!("[FAIL] {dir}: {e}");
            return Some(1);
        }
    };
    let folder = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let all = m.all_behaviors();
    println!("{dir}: behavior {}개", all.len());
    for b in &all {
        println!("  {:<16} on={:<16} {:?}{}", b.name, b.on.to_string(), b.mode(), if b.moves() { " 움직임" } else { "" });
    }
    if folder.starts_with('_') {
        println!("[PASS] {dir}: 테스트용 폴더라 고유 행동 규칙은 건너뜀");
        return Some(0);
    }
    let errs = m.validate_character(&m.siblings());
    if errs.is_empty() {
        println!("[PASS] {dir}");
        Some(0)
    } else {
        for e in &errs {
            println!("  - {e}");
        }
        println!("[FAIL] {dir}: {}개 규칙 위반", errs.len());
        Some(1)
    }
}

/// `--render-state <json> --out <png> [--size px] [--wiggle]`, `--render-all <dir> [--size px]`,
/// `--render-timeline <dir> [--fps n] [--secs n] [--scenario demo|idle|milestone] [--start 초] [--keys]`.
fn cli_render(args: &[String]) -> Option<Result<(), String>> {
    let get = |k: &str| args.iter().position(|a| a == k).and_then(|i| args.get(i + 1)).cloned();
    let state_arg = get("--render-state");
    let all_arg = get("--render-all");
    let tl_arg = get("--render-timeline");
    let bhv_arg = get("--render-behaviors");
    if state_arg.is_none() && all_arg.is_none() && tl_arg.is_none() && bhv_arg.is_none() {
        return None;
    }
    Some((|| {
        let mut manifest = match get("--character-dir") {
            Some(d) => Manifest::load_dir(std::path::Path::new(&d)),
            None => Manifest::load(get("--character").as_deref()),
        }
        .map_err(|e| e.to_string())?;
        // --job <id>: 책상에 놓을 직군 소품 (없으면 캐릭터 소품만)
        manifest.job = get("--job");
        let size: u32 = get("--size").map(|s| s.parse().map_err(|_| "--size")).transpose()?.unwrap_or(480);
        // --keys: 입력 키 보기를 켠 채로 (캐릭터 위에 말풍선 띠를 더한다, --render-timeline 에서만)
        let keys_on = tl_arg.is_some() && args.iter().any(|a| a == "--keys");
        let pad = if keys_on { (size as f64 * typing_pet::keyecho::BAND).round() as u32 } else { 0 };
        let mut off = render::Offscreen::with_pad(&manifest, size, pad)?;
        let mut keys = typing_pet::keyecho::KeyEcho::default();
        if let Some((x, top)) = render::head_spot(&render::load_layers(&manifest)) {
            keys.set_spot(x, top);
        }
        if let Some(json) = state_arg {
            let st: PetState = serde_json::from_str(&json).map_err(|e| format!("상태 JSON: {e}"))?;
            let out = get("--out").ok_or("--out 필요")?;
            let frame = typing_pet::settled_frame(&manifest, st, args.iter().any(|a| a == "--wiggle"));
            off.render(&frame).save(&out).map_err(|e| e.to_string())?;
            println!("{out}");
        }
        if let Some(dir) = all_arg {
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            for (name, st, wiggle) in typing_pet::all_states() {
                let frame = typing_pet::settled_frame(&manifest, st, wiggle);
                let path = format!("{dir}/{name}.png");
                off.render(&frame).save(&path).map_err(|e| e.to_string())?;
            }
            for (name, frame) in typing_pet::behavior_frames(&manifest) {
                off.render(&frame).save(format!("{dir}/{name}.png")).map_err(|e| e.to_string())?;
            }
            println!("{dir}");
        }
        // --pairs: 변형이 있는 프레임마다 변형만 뺀 정지 프레임 <번호>_s.png 도 (움직임 QA)
        let pairs = args.iter().any(|a| a == "--pairs");
        if let Some(dir) = bhv_arg {
            // 모든 behavior 를 처음부터 끝까지: <dir>/<이름>/<번호>.png
            let fps: u64 = get("--fps").and_then(|s| s.parse().ok()).unwrap_or(20);
            for b in manifest.all_behaviors() {
                let Some(frames) = typing_pet::behavior_run(&manifest, &b.name, fps) else { continue };
                let d = format!("{dir}/{}", b.name);
                std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
                let mut log = Vec::new();
                for (i, (f, still)) in frames.iter().enumerate() {
                    off.render(f).save(format!("{d}/{i:05}.png")).map_err(|e| e.to_string())?;
                    let def = f.cmds.iter().find_map(|c| c.deform.clone());
                    if pairs && f != still {
                        off.render(still).save(format!("{d}/{i:05}_s.png")).map_err(|e| e.to_string())?;
                    }
                    // 섞인 프레임은 한 장으로 고른 기준 <번호>_u.png (T1)
                    if pairs && typing_pet::is_blend(f) {
                        off.render(&typing_pet::unblend(f)).save(format!("{d}/{i:05}_u.png")).map_err(|e| e.to_string())?;
                    }
                    log.push(serde_json::json!({ "i": i, "deform": def, "mix": typing_pet::is_blend(f) }));
                }
                std::fs::write(format!("{d}/frames.json"), serde_json::to_string(&log).unwrap_or_default()).map_err(|e| e.to_string())?;
            }
            println!("{dir}");
        }
        if let Some(dir) = tl_arg {
            // 시나리오 입력을 실제 상태 머신/연출에 넣고 fps 간격으로 그린다
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let fps: u64 = get("--fps").and_then(|s| s.parse().ok()).unwrap_or(30);
            let secs: u64 = get("--secs").and_then(|s| s.parse().ok()).unwrap_or(16);
            let t0 = Instant::now();
            let mut pet = Pet::new(manifest.timing.clone(), manifest.keys.clone(), t0);
            let mut anim = Animator::new(&manifest, 240.0, t0);
            // --pairs: 움직임만 뺀 manifest 로 같은 입력을 받는 두 번째 애니메이터 (정지 기준 프레임)
            let still_m = typing_pet::still_manifest(&manifest);
            let mut still = Animator::new(&still_m, 240.0, t0);
            still.reseed(7);
            let scenario = get("--scenario").unwrap_or_else(|| "demo".into());
            let inputs = typing_pet::scenario_inputs(&scenario)
                .ok_or(format!("알 수 없는 --scenario: {scenario} (demo, idle, milestone, wake, burst, levels, ambient, keys, mouse)"))?;
            // 같은 시나리오는 같은 결과 (캐릭터끼리 비교할 수 있게)
            pet.reseed(7, t0);
            anim.reseed(7);
            // --start 초 이전 프레임은 상태만 진행하고 그리지 않는다
            let start_ms: u64 = get("--start").and_then(|s| s.parse().ok()).unwrap_or(0) * 1000;
            let mut next = 0;
            let mut log = Vec::new();
            for f in 0..fps * secs {
                let now_ms = f * 1000 / fps;
                // 이 프레임까지 들어온 커서 이동량 (움직임 QA: 손이 커서 방향을 따라가는지)
                let mut cursor = [0i32; 2];
                while next < inputs.len() && inputs[next].0 <= now_ms {
                    let (ms, i) = inputs[next];
                    if let Input::MouseMove { dx, dy } = i {
                        cursor = [cursor[0] + dx, cursor[1] + dy];
                    }
                    pet.on_input(i, t0 + Duration::from_millis(ms));
                    if let (true, Input::Key(code)) = (keys_on, i) {
                        keys.push(code, t0 + Duration::from_millis(ms));
                    }
                    let at = t0 + Duration::from_millis(ms);
                    pet.advance(at);
                    let ev = pet.drain_events();
                    anim.update(pet.state(at), &ev, at);
                    still.update(pet.state(at), &ev, at);
                    next += 1;
                }
                let now = t0 + Duration::from_millis(now_ms);
                pet.advance(now);
                let st = pet.state(now);
                let ev = pet.drain_events();
                anim.update(st, &ev, now);
                still.update(st, &ev, now);
                let started = anim.drain_started();
                let sprites = keys.sprites(now);
                if now_ms < start_ms {
                    anim.frame(now);
                    still.frame(now);
                    continue;
                }
                let frame = anim.frame(now);
                off.render_scene(&frame, &sprites).save(format!("{dir}/{f:05}.png")).map_err(|e| e.to_string())?;
                let def = frame.cmds.iter().find_map(|c| c.deform.clone());
                let still_f = still.frame(now);
                if pairs && still_f != frame {
                    off.render_scene(&still_f, &sprites).save(format!("{dir}/{f:05}_s.png")).map_err(|e| e.to_string())?;
                }
                // 섞인 프레임은 한 장으로 고른 기준 _u (T1), 키 빛이 있는 프레임은 빛을 뺀 기준 _g (T4)
                if pairs && typing_pet::is_blend(&frame) {
                    off.render_scene(&typing_pet::unblend(&frame), &sprites).save(format!("{dir}/{f:05}_u.png")).map_err(|e| e.to_string())?;
                }
                if pairs && typing_pet::has_glow(&frame) {
                    off.render_scene(&typing_pet::without_glow(&frame), &sprites).save(format!("{dir}/{f:05}_g.png")).map_err(|e| e.to_string())?;
                }
                log.push(serde_json::json!({
                    "ms": now_ms, "state": st, "score": (pet.score(now) * 10.0).round() / 10.0,
                    "started": started, "playing": anim.playing(now), "deform": def, "cursor": cursor,
                    "hand": frame.cmds.iter().find(|c| c.layers().contains(&"fx/mouse")).map(|c| c.offset),
                    "mix": typing_pet::is_blend(&frame),
                }));
            }
            std::fs::write(format!("{dir}/timeline.json"), serde_json::to_string(&log).unwrap_or_default()).map_err(|e| e.to_string())?;
            println!("{dir}");
        }
        Ok(())
    })())
}

fn main() {
    let mut logger = env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info"));
    // .app 으로 실행하면 stderr 가 없으므로 ~/Library/Logs/typing-pet.log 에 남긴다
    if mac::bundle_path().is_some() {
        if let Some(f) = dirs::home_dir()
            .map(|h| h.join("Library/Logs/typing-pet.log"))
            .and_then(|p| std::fs::File::create(p).ok())
        {
            logger.target(env_logger::Target::Pipe(Box::new(f)));
        }
    }
    logger.init();
    let args: Vec<String> = std::env::args().collect();
    // --login-item on|off: 로그인 시 자동 실행 켜기/끄기 (메뉴와 같은 동작, .app 번들에서만 켤 수 있음)
    if let Some(i) = args.iter().position(|a| a == "--login-item") {
        let on = args.get(i + 1).map(String::as_str) == Some("on");
        match mac::set_login_item(on) {
            Ok(()) => println!("로그인 항목: {}", if mac::login_item_enabled() { "켜짐" } else { "꺼짐" }),
            Err(e) => {
                eprintln!("로그인 항목 변경 실패: {e}");
                std::process::exit(1);
            }
        }
        return;
    }
    if let Some(code) = cli_check(&args) {
        std::process::exit(code);
    }
    if let Some(r) = cli_render(&args) {
        if let Err(e) = r {
            eprintln!("렌더 실패: {e}");
            std::process::exit(1);
        }
        return;
    }

    trace::init(Instant::now());
    let cfg = Config::load();
    // 설정의 캐릭터 폴더가 없어졌으면 기본 캐릭터로
    let manifest = Manifest::load(cfg.character.as_deref())
        .or_else(|e| {
            log::warn!("캐릭터 {:?} 로딩 실패, 기본 캐릭터 사용: {e}", cfg.character);
            Manifest::load(None)
        })
        .unwrap_or_else(|e| {
            eprintln!("manifest 로딩 실패: {e}");
            std::process::exit(1);
        });
    log::info!("캐릭터 {} ({}), 레이어 {}개", manifest.name, manifest.dir.display(), manifest.layers.len());

    let event_loop = EventLoop::<AppEvent>::with_user_event()
        .with_activation_policy(ActivationPolicy::Accessory)
        .build()
        .expect("이벤트 루프 생성 실패");
    event_loop.set_control_flow(ControlFlow::Wait);
    let mut app = App::new(cfg, manifest, event_loop.create_proxy());
    event_loop.run_app(&mut app).expect("이벤트 루프 실행 실패");
}
