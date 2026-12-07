//! 캐릭터 루트 여러 곳 (사용자 폴더 + 앱에 들어 있는 폴더) 에서 캐릭터 찾기.
//! 임시 폴더에 manifest 만 만들어 돈다 (GPU, 실제 캐릭터 불필요).

use std::path::{Path, PathBuf};

use typing_pet::config::Manifest;

/// 테스트마다 다른 빈 폴더.
fn fresh(name: &str) -> PathBuf {
    let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    root
}

fn put(root: &Path, dir: &str, manifest: &str) {
    let d = root.join(dir);
    std::fs::create_dir_all(&d).unwrap();
    std::fs::write(d.join("manifest.toml"), manifest).unwrap();
}

fn names(v: &[(String, String)]) -> Vec<(&str, &str)> {
    v.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect()
}

#[test]
fn user_folder_characters_join_the_menu_and_win_on_the_same_name() {
    let root = fresh("chars_roots_merge");
    let (user, main) = (root.join("user"), root.join("main"));
    put(&main, "usagi", "name = \"usagi\"\ntitle = \"우사기\"\n");
    put(&main, "kani", "name = \"kani\"\ntitle = \"카니\"\n");
    put(&main, "_test", "name = \"_test\"\n");
    put(&user, "mine", "name = \"mine\"\ntitle = \"내 캐릭터\"\n");
    put(&user, "usagi", "name = \"usagi\"\ntitle = \"우사기 (내가 고침)\"\n");
    put(&user, "_draft", "name = \"_draft\"\n");
    let roots = [user.clone(), main.clone()];

    // 메뉴 이름순, 같은 폴더 이름은 사용자 폴더 것 하나만
    assert_eq!(names(&Manifest::available_in_all(&roots)), [("mine", "내 캐릭터"), ("usagi", "우사기 (내가 고침)"), ("kani", "카니")]);
    assert_eq!(Manifest::find_in(&roots, "usagi"), Some(user.join("usagi")));
    assert_eq!(Manifest::find_in(&roots, "kani"), Some(main.join("kani")));
    assert_eq!(Manifest::find_in(&roots, "nobody"), None);

    // 사용자 폴더가 없는 (처음 실행) 경우는 예전과 같다
    let only_main = [root.join("missing"), main.clone()];
    assert_eq!(Manifest::available_in_all(&only_main), Manifest::available_in(&main));
}

#[test]
fn a_folder_without_manifest_does_not_hide_the_bundled_character() {
    let root = fresh("chars_roots_empty_dir");
    let (user, main) = (root.join("user"), root.join("main"));
    put(&main, "usagi", "name = \"usagi\"\n");
    // 사용자 폴더에 이름만 같은 빈 폴더 (복사하다 만 상태)
    std::fs::create_dir_all(user.join("usagi")).unwrap();
    let roots = [user, main.clone()];
    assert_eq!(Manifest::find_in(&roots, "usagi"), Some(main.join("usagi")));
    assert_eq!(names(&Manifest::available_in_all(&roots)), [("usagi", "usagi")]);
}

#[test]
fn user_folder_character_uses_the_bundled_desk_props() {
    let root = fresh("chars_roots_props");
    let (user, main) = (root.join("user"), root.join("main"));
    let test_manifest = std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("characters/_test/manifest.toml")).unwrap();
    put(&user, "mine", &test_manifest);
    let props = main.join("_props");
    std::fs::create_dir_all(props.join("layers")).unwrap();
    std::fs::write(
        props.join("props.toml"),
        r#"
[[prop]]
id = "mug"
title = "머그"
slot = "left_back"
foot = [100.0, 400.0]

[[prop]]
id = "ghost"
title = "그림 없는 소품"
slot = "left_front"
foot = [110.0, 460.0]

[[job]]
id = "basic"
title = "기본"
items = ["mug"]
"#,
    )
    .unwrap();
    std::fs::write(props.join("layers/mug.png"), b"png").unwrap();

    // 사용자 폴더에는 _props 가 없다: 그대로 읽으면 소품도 직군도 없다
    let alone = Manifest::load_dir(&user.join("mine")).unwrap();
    assert!(alone.catalog.jobs.is_empty() && !alone.layers.iter().any(|l| l.starts_with("prop/")));

    // 소품 루트를 따로 주면 그쪽 직군과 그림을 쓴다 (그림 파일이 있는 소품만 레이어가 된다)
    let m = Manifest::load_dir_with(&user.join("mine"), Some(&main)).unwrap();
    assert_eq!(m.dir, user.join("mine"));
    assert_eq!(m.catalog.jobs.iter().map(|j| j.id.as_str()).collect::<Vec<_>>(), ["basic"]);
    assert!(m.layers.iter().any(|l| l == "prop/mug"));
    assert!(!m.layers.iter().any(|l| l == "prop/ghost"));
    assert_eq!(m.layer_path("prop/mug"), props.join("layers/mug.png"));
    // 캐릭터 그림은 여전히 자기 폴더에서
    assert_eq!(m.layer_path("base"), user.join("mine/layers/base.png"));
}

#[test]
fn user_characters_folder_sits_next_to_the_config_file() {
    // 다른 테스트와 겹치지 않게 이 테스트만 환경 변수를 만진다 (tests/unit.rs 는 다른 프로세스)
    let root = fresh("chars_user_dir");
    unsafe { std::env::set_var("TYPING_PET_CONFIG", root.join("config.toml")) };
    assert_eq!(Manifest::user_characters_dir(), Some(root.join("characters")));

    // 폴더가 아직 없으면 루트 목록에 넣지 않는다
    let main = Manifest::characters_dir();
    assert_eq!(Manifest::roots(), [main.clone()]);
    std::fs::create_dir_all(root.join("characters")).unwrap();
    assert_eq!(Manifest::roots(), [root.join("characters"), main]);
}
