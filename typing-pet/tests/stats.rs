//! 오늘의 타이핑 통계: 세기, 가장 빨랐던 1분, 날짜 넘어가기, 파일.
//! 시각과 날짜를 테스트가 직접 넣는다 (실제 입력, 시계 불필요).

use std::path::PathBuf;
use std::time::{Duration, Instant};

use typing_pet::input::Input;
use typing_pet::stats::{self, Day, Stats};

const TODAY: &str = "2026-12-07";

fn ms(v: u64) -> Duration {
    Duration::from_millis(v)
}

fn fresh(name: &str) -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[test]
fn counts_key_presses_but_not_modifiers_or_mouse() {
    let t0 = Instant::now();
    let mut s = Stats::new(None, TODAY);
    assert_eq!(s.label(), "오늘 0타");
    assert!(!s.dirty());
    assert!(s.on_input(Input::Key(0), TODAY, t0));
    assert!(s.on_input(Input::Key(49), TODAY, t0 + ms(100)));
    // Shift, Cmd, Caps Lock, Fn 만 누른 것과 마우스는 세지 않는다
    for code in [56, 60, 55, 54, 59, 62, 58, 61, 57, 63] {
        assert!(stats::is_modifier(code), "{code}");
        assert!(!s.on_input(Input::Key(code), TODAY, t0 + ms(200)));
    }
    assert!(!s.on_input(Input::MouseClick, TODAY, t0 + ms(300)));
    assert!(!s.on_input(Input::MOVE, TODAY, t0 + ms(400)));
    // Enter, Backspace, Esc, 화살표는 친 키다
    for code in [36, 51, 53, 123] {
        assert!(!stats::is_modifier(code));
        assert!(s.on_input(Input::Key(code), TODAY, t0 + ms(500)));
    }
    assert_eq!(s.day(), &Day { date: TODAY.into(), keys: 6, best_minute: 6 });
    assert!(s.dirty());
}

#[test]
fn best_minute_is_the_busiest_sliding_60_seconds() {
    let t0 = Instant::now();
    let mut s = Stats::new(None, TODAY);
    // 0~9초: 초당 1키 (10키)
    for k in 0..10 {
        s.on_input(Input::Key(0), TODAY, t0 + ms(k * 1_000));
    }
    assert_eq!(s.day().best_minute, 10);
    // 50~59.9초: 0.1초마다 (100키). 0초부터의 60초 안에 110키가 다 들어온다
    for k in 0..100 {
        s.on_input(Input::Key(0), TODAY, t0 + ms(50_000 + k * 100));
    }
    assert_eq!(s.day().best_minute, 110);
    // 정확히 60초 지난 키는 창에서 빠진다: 60.0초의 키는 0초의 키와 같은 1분이 아니다
    s.on_input(Input::Key(0), TODAY, t0 + ms(60_000));
    assert_eq!(s.day().best_minute, 110);
    // 한참 쉬고 천천히 쳐도 최고 기록은 그대로, 친 수는 계속 는다
    for k in 0..5 {
        s.on_input(Input::Key(0), TODAY, t0 + ms(600_000 + k * 2_000));
    }
    assert_eq!(s.day(), &Day { date: TODAY.into(), keys: 116, best_minute: 110 });
    assert_eq!(s.label(), "오늘 116타 (최고 분당 110타)");
}

#[test]
fn a_new_day_starts_from_zero_even_mid_burst() {
    let t0 = Instant::now();
    let mut s = Stats::new(None, TODAY);
    for k in 0..30 {
        s.on_input(Input::Key(0), TODAY, t0 + ms(k * 100));
    }
    assert_eq!(s.day().keys, 30);
    // 자정을 넘긴 직후의 키: 어제 친 30키는 오늘의 "가장 빨랐던 1분" 에 들어가지 않는다
    assert!(s.on_input(Input::Key(0), "2026-12-08", t0 + ms(3_100)));
    assert_eq!(s.day(), &Day { date: "2026-12-08".into(), keys: 1, best_minute: 1 });
    // 다음 날 아침 마우스만 움직여도 메뉴의 어제 숫자가 0 으로 바뀐다
    assert!(s.on_input(Input::MOVE, "2026-12-09", t0 + ms(50_000)));
    assert_eq!(s.day(), &Day { date: "2026-12-09".into(), keys: 0, best_minute: 0 });
    assert_eq!(s.label(), "오늘 0타");
    assert!(!s.on_input(Input::MOVE, "2026-12-09", t0 + ms(50_100)));
}

#[test]
fn file_holds_only_the_date_and_two_numbers_and_survives_a_restart() {
    let dir = fresh("stats_file");
    let path = dir.join("nested/stats.toml");
    let t0 = Instant::now();
    let mut s = Stats::new(None, TODAY);
    // 바뀐 것이 없으면 파일을 만들지 않는다
    s.save(&path).unwrap();
    assert!(!path.exists());
    for k in 0..1_234 {
        s.on_input(Input::Key((k % 40) as u16), TODAY, t0 + ms(k * 50));
    }
    s.save(&path).unwrap();
    assert!(!s.dirty());
    let text = std::fs::read_to_string(&path).unwrap();
    assert_eq!(text, "date = \"2026-12-07\"\nkeys = 1234\nbest_minute = 1200\n");
    assert!(!path.with_extension("toml.tmp").exists());

    // 같은 날 다시 켜면 이어서 센다 (최근 1분 창은 새로 시작)
    let mut again = Stats::new(Stats::load(&path), TODAY);
    assert_eq!(again.day(), &Day { date: TODAY.into(), keys: 1_234, best_minute: 1_200 });
    assert!(!again.dirty());
    again.on_input(Input::Key(0), TODAY, Instant::now());
    assert_eq!(again.day(), &Day { date: TODAY.into(), keys: 1_235, best_minute: 1_200 });
    assert_eq!(again.label(), "오늘 1,235타 (최고 분당 1,200타)");

    // 다음 날 켜면 0 에서
    assert_eq!(Stats::new(Stats::load(&path), "2026-12-08").day(), &Day { date: "2026-12-08".into(), keys: 0, best_minute: 0 });
}

#[test]
fn missing_or_broken_file_starts_from_zero() {
    let dir = fresh("stats_broken");
    std::fs::create_dir_all(&dir).unwrap();
    assert_eq!(Stats::load(&dir.join("none.toml")), None);
    let path = dir.join("stats.toml");
    std::fs::write(&path, "keys = [oops").unwrap();
    assert_eq!(Stats::load(&path), None);
    std::fs::write(&path, "keys = -5\n").unwrap();
    assert_eq!(Stats::load(&path), None);
    // 날짜가 빠진 파일은 오늘 것이 아니다
    std::fs::write(&path, "keys = 99\n").unwrap();
    assert_eq!(Stats::new(Stats::load(&path), TODAY).day().keys, 0);
}

#[test]
fn numbers_are_grouped_by_thousands() {
    let cases = [(0, "0"), (7, "7"), (999, "999"), (1_000, "1,000"), (12_340, "12,340"), (123_456, "123,456"), (1_000_000, "1,000,000"), (u64::MAX, "18,446,744,073,709,551,615")];
    for (n, want) in cases {
        assert_eq!(stats::group(n), want);
    }
}

#[test]
fn dates_follow_the_calendar() {
    let day = 86_400;
    assert_eq!(stats::date_string(0), "1970-01-01");
    assert_eq!(stats::date_string(day - 1), "1970-01-01");
    assert_eq!(stats::date_string(day), "1970-01-02");
    // 윤일: 2000 은 윤년 (400 의 배수), 2024-02-29 다음은 03-01
    assert_eq!(stats::date_string(951_782_400), "2000-02-29");
    assert_eq!(stats::date_string(1_709_164_800), "2024-02-29");
    assert_eq!(stats::date_string(1_709_164_800 + day), "2024-03-01");
    // 해 넘어가기
    assert_eq!(stats::date_string(1_798_761_599), "2026-12-31");
    assert_eq!(stats::date_string(1_798_761_600), "2027-01-01");
    // 한국 시간 (UTC+9): UTC 로 12-06 15:00 이면 12-07 00:00
    assert_eq!(stats::date_string(1_796_569_200), "2026-12-06");
    assert_eq!(stats::date_string(1_796_569_200 + 9 * 3_600), "2026-12-07");
    // 오늘 날짜는 같은 모양이다
    let today = stats::today();
    assert_eq!(today.len(), 10);
    assert!(today.as_str() >= "2026-01-01", "{today}");
}

#[test]
fn stats_file_sits_next_to_the_config_file_and_old_configs_default_to_on() {
    let dir = fresh("stats_path");
    // SAFETY: 이 파일에서 이 테스트만 환경 변수를 쓴다 (tests/unit.rs 는 다른 프로세스)
    unsafe { std::env::set_var("TYPING_PET_CONFIG", dir.join("config.toml")) };
    assert_eq!(Stats::path(), Some(dir.join("stats.toml")));
    let old: typing_pet::config::Config = toml::from_str("size = 200.0\n").unwrap();
    assert!(old.typing_stats);
}
