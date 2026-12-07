//! 맨 앞 앱에 따라 직군 고르기: 대응표 찾기, 머문 시간, 설정 파일.
//! 테스트 안에서 만든 직군 목록으로 돈다 (실제 앱, GPU 불필요).

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use typing_pet::appjob::{self, AppWatch, DEFAULTS, DWELL};
use typing_pet::config::Config;
use typing_pet::desk::Catalog;

fn ms(v: u64) -> Duration {
    Duration::from_millis(v)
}

fn catalog() -> Catalog {
    let job = |id: &str| format!("[[job]]\nid = \"{id}\"\ntitle = \"{id}\"\nitems = []\n");
    toml::from_str(&["basic", "developer", "designer", "planner", "marketer", "finance", "infra", "security"].map(job).concat()).unwrap()
}

fn table(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

#[test]
fn default_table_maps_known_apps_and_prefixes() {
    let none = BTreeMap::new();
    assert_eq!(appjob::job_for("com.microsoft.VSCode", &none), Some("developer"));
    assert_eq!(appjob::job_for("com.figma.Desktop", &none), Some("designer"));
    assert_eq!(appjob::job_for("com.microsoft.Excel", &none), Some("finance"));
    // `com.jetbrains.*` 한 줄이 IDE 전부를 받는다
    assert_eq!(appjob::job_for("com.jetbrains.intellij", &none), Some("developer"));
    assert_eq!(appjob::job_for("com.jetbrains.WebStorm", &none), Some("developer"));
    // 앞부분만 비슷한 다른 앱이나 대소문자가 다른 ID 는 받지 않는다
    assert_eq!(appjob::job_for("com.jetbrainsfake.app", &none), None);
    assert_eq!(appjob::job_for("com.microsoft.vscode", &none), None);
    assert_eq!(appjob::job_for("com.apple.Safari", &none), None);
}

#[test]
fn default_table_only_names_jobs_the_app_ships_and_has_no_duplicate_keys() {
    let c = catalog();
    let mut seen = std::collections::BTreeSet::new();
    for (bundle, job) in DEFAULTS {
        assert!(c.job(job).is_some(), "{bundle}: 없는 직군 {job}");
        assert!(seen.insert(*bundle), "{bundle} 이 두 번 나옴");
        assert!(!bundle.is_empty() && *bundle != "*", "모든 앱을 받는 줄은 두지 않는다");
    }
}

#[test]
fn user_table_wins_and_exact_id_beats_prefix() {
    let user = table(&[("com.microsoft.VSCode", "infra"), ("com.example.*", "planner"), ("com.example.draw", "designer"), ("com.example.draw.*", "marketer")]);
    assert_eq!(appjob::job_for("com.microsoft.VSCode", &user), Some("infra"));
    assert_eq!(appjob::job_for("com.example.draw", &user), Some("designer"));
    // 앞부분이 여러 줄에 맞으면 가장 긴 것
    assert_eq!(appjob::job_for("com.example.draw.pro", &user), Some("marketer"));
    assert_eq!(appjob::job_for("com.example.notes", &user), Some("planner"));
    // 설정에 없는 앱은 기본 대응표
    assert_eq!(appjob::job_for("com.figma.Desktop", &user), Some("designer"));
    // 설정의 앞부분 줄이 기본 대응표의 같은 ID 줄보다 먼저다
    let broad = table(&[("com.*", "security")]);
    assert_eq!(appjob::job_for("com.microsoft.Excel", &broad), Some("security"));
}

#[test]
fn unmapped_app_or_unknown_job_falls_back_to_the_menu_choice() {
    let c = catalog();
    let none = BTreeMap::new();
    assert_eq!(appjob::resolve(Some("com.microsoft.VSCode"), &none, &c, Some("basic")).as_deref(), Some("developer"));
    assert_eq!(appjob::resolve(Some("com.apple.Safari"), &none, &c, Some("basic")).as_deref(), Some("basic"));
    // 맨 앞 앱을 모를 때 (이 앱 자신이 맨 앞)
    assert_eq!(appjob::resolve(None, &none, &c, Some("basic")).as_deref(), Some("basic"));
    // 메뉴에서 직군을 고르지 않은 상태 (캐릭터 소품만)
    assert_eq!(appjob::resolve(Some("com.apple.Safari"), &none, &c, None), None);
    // 없는 직군 id 로 덮어쓰면 그 앱은 대응하지 않는 앱이 된다 (기본 대응표로 넘어가지 않는다)
    let off = table(&[("com.microsoft.VSCode", "none")]);
    assert_eq!(appjob::resolve(Some("com.microsoft.VSCode"), &off, &c, Some("basic")).as_deref(), Some("basic"));
    // 직군 목록이 없는 빌드 (공개 저장소: _props 없음) 에서는 늘 메뉴 선택
    assert_eq!(appjob::resolve(Some("com.microsoft.VSCode"), &none, &Catalog::default(), Some("basic")).as_deref(), Some("basic"));
}

#[test]
fn app_must_stay_in_front_for_the_dwell_time() {
    let t0 = Instant::now();
    let mut w = AppWatch::default();
    assert_eq!(w.current(), None);
    assert!(!w.observe(Some("a"), t0));
    assert_eq!(w.deadline(), Some(t0 + DWELL));
    assert!(!w.observe(Some("a"), t0 + DWELL - ms(1)));
    assert_eq!(w.current(), None);
    assert!(w.observe(Some("a"), t0 + DWELL));
    assert_eq!(w.current(), Some("a"));
    assert_eq!(w.deadline(), None);
    // 같은 앱을 다시 봐도 바뀐 게 아니다
    assert!(!w.observe(Some("a"), t0 + DWELL + ms(500)));
    assert_eq!(w.deadline(), None);
}

#[test]
fn passing_through_another_app_does_not_switch() {
    let t0 = Instant::now();
    let mut w = AppWatch::default();
    w.set(Some("a".into()));
    // a -> b (0.6초) -> a: b 는 스쳐 지나갔다
    assert!(!w.observe(Some("b"), t0));
    assert!(!w.observe(Some("a"), t0 + ms(600)));
    assert_eq!(w.deadline(), None);
    assert!(!w.observe(Some("a"), t0 + DWELL + ms(100)));
    assert_eq!(w.current(), Some("a"));
    // a -> b -> c: 머문 시간은 c 를 처음 본 때부터 다시 센다
    let t1 = t0 + ms(5_000);
    assert!(!w.observe(Some("b"), t1));
    assert!(!w.observe(Some("c"), t1 + ms(1_000)));
    assert_eq!(w.deadline(), Some(t1 + ms(1_000) + DWELL));
    assert!(!w.observe(Some("c"), t1 + DWELL + ms(100)));
    assert!(w.observe(Some("c"), t1 + ms(1_000) + DWELL));
    assert_eq!(w.current(), Some("c"));
}

#[test]
fn unknown_front_app_cancels_the_wait_without_leaving_a_past_deadline() {
    let t0 = Instant::now();
    let mut w = AppWatch::default();
    w.set(Some("a".into()));
    assert!(!w.observe(Some("b"), t0));
    // 기다리는 중에 맨 앞이 이 앱 자신이 됐다 (캐릭터를 눌렀다): 지난 시각을 계속 깨울 시각으로 남기면 이벤트 루프가 쉬지 못한다
    assert!(!w.observe(None, t0 + DWELL + ms(10)));
    assert_eq!(w.deadline(), None);
    assert_eq!(w.current(), Some("a"));
    // 다시 b 가 보이면 그때부터 센다
    assert!(!w.observe(Some("b"), t0 + ms(3_000)));
    assert!(w.observe(Some("b"), t0 + ms(3_000) + DWELL));
}

#[test]
fn config_keeps_the_app_table_and_old_files_still_load() {
    // 예전 설정 파일 (새 키 없음): 자동 전환은 꺼져 있고 표는 비어 있다
    let old: Config = toml::from_str("size = 200.0\njob = \"developer\"\n").unwrap();
    assert!(!old.auto_job && old.app_jobs.is_empty());
    // 빈 표는 파일에 쓰지 않는다
    let text = toml::to_string_pretty(&Config::default()).unwrap();
    assert!(!text.contains("app_jobs"), "{text}");
    // 위치(배열) 뒤에 표가 와도 그대로 돌아온다
    let mut c = Config::default();
    c.position = Some((10.0, 20.0));
    c.auto_job = true;
    c.app_jobs = table(&[("com.tinyspeck.slackmacgap", "marketer"), ("com.jetbrains.*", "infra")]);
    let text = toml::to_string_pretty(&c).unwrap();
    assert_eq!(toml::from_str::<Config>(&text).unwrap(), c, "{text}");
}
