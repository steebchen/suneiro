//! Keep pre-Suneiro installations usable without moving databases or attachments.

use std::path::{Path, PathBuf};

/// The identifier of the app that users have. Only its released build opens their data.
const RELEASED: &str = "com.suneiro.desktop";
/// This is the app that users get: only `.github/workflows/release.yml` sets the variable, while it compiles. Every other build,
/// also `pnpm build`, keeps away from the user's data, keychain entries and archived workspaces, and doesn't update itself.
pub const RELEASE: bool = option_env!("SUNEIRO_RELEASE_BUILD").is_some() && !cfg!(debug_assertions);
/// Names the data folder of every other build.
pub const DATA_DIR_VAR: &str = "SUNEIRO_DATA_DIR";

/// Where this build keeps secrets of a kind in the keychain.
pub fn keychain_service(kind: &str) -> String {
    service(kind, RELEASE)
}
fn service(kind: &str, release: bool) -> String {
    format!("{RELEASED}.{kind}{}", if release { "" } else { ".dev" })
}

/// The data folder of this build. `preferred`: the one that its identifier gives it.
pub fn app_data_dir(preferred: &Path) -> PathBuf {
    build_data_dir(preferred, RELEASE, std::env::var_os(DATA_DIR_VAR).map(PathBuf::from))
}

/// Opening the data is enough to change it: the schema is updated, and archived workspaces whose date has passed are
/// deleted. So a build for development or for a proof never gets the user's own folder, also not the old one of Runner,
/// unless the variable names it.
fn build_data_dir(preferred: &Path, release: bool, named: Option<PathBuf>) -> PathBuf {
    let released = preferred.file_name().is_some_and(|name| name == RELEASED);
    if released && release {
        return data_dir(preferred);
    }
    if let Some(named) = named.filter(|dir| !dir.as_os_str().is_empty()) {
        return std::path::absolute(&named).unwrap_or(named);
    }
    if released { preferred.with_file_name(format!("{RELEASED}.dev")) } else { preferred.to_path_buf() }
}

/// Existing Suneiro data wins. Otherwise keep using Runner's directory in place:
/// transcript attachment paths are absolute, and SQLite may have WAL sidecars.
fn data_dir(preferred: &Path) -> PathBuf {
    if database_path(preferred).is_file() {
        return preferred.to_path_buf();
    }
    if let Some(parent) = preferred.parent() {
        let legacy = parent.join("dev.runner.desktop");
        if database_path(&legacy).is_file() {
            return legacy;
        }
    }
    preferred.to_path_buf()
}

/// New installations use the new name; existing databases remain in place.
pub fn database_path(dir: &Path) -> PathBuf {
    let current = dir.join("suneiro.sqlite");
    let legacy = dir.join("runner.sqlite");
    if !current.exists() && legacy.is_file() { legacy } else { current }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;

    #[test]
    fn fresh_install_uses_suneiro() {
        let root = tempfile::tempdir().unwrap();
        let preferred = root.path().join("com.suneiro.desktop");
        assert_eq!(data_dir(&preferred), preferred);
        assert_eq!(database_path(&preferred), preferred.join("suneiro.sqlite"));
    }

    #[test]
    fn upgrade_reads_legacy_data_and_keeps_attachments_in_place() {
        let root = tempfile::tempdir().unwrap();
        let legacy = root.path().join("dev.runner.desktop");
        let preferred = root.path().join("com.suneiro.desktop");
        let old = Store::open(&legacy.join("runner.sqlite")).unwrap();
        old.set_setting("settings", r#"{"branchPrefix":"custom/"}"#).unwrap();
        std::fs::create_dir_all(legacy.join("attachments")).unwrap();
        std::fs::write(legacy.join("attachments/image.png"), b"image").unwrap();
        // Tauri can create its new directory before the core starts.
        std::fs::create_dir_all(&preferred).unwrap();
        let resolved = data_dir(&preferred);
        assert_eq!(resolved, legacy);
        let upgraded = Store::open(&database_path(&resolved)).unwrap();
        assert_eq!(upgraded.setting("settings").unwrap(), old.setting("settings").unwrap());
        assert!(resolved.join("attachments/image.png").is_file());
        assert!(!preferred.join("suneiro.sqlite").exists());
    }

    #[test]
    fn only_the_released_app_opens_the_users_data() {
        let root = tempfile::tempdir().unwrap();
        let real = root.path().join("com.suneiro.desktop");
        let legacy = root.path().join("dev.runner.desktop");
        let proof = root.path().join("com.suneiro.desktop.switchproof");
        let _old = Store::open(&legacy.join("runner.sqlite")).unwrap();
        // Only the old folder is there, as on a Mac that has Suneiro since it was Runner; then the new one, too.
        for has_new in [false, true] {
            if has_new {
                let _new = Store::open(&real.join("suneiro.sqlite")).unwrap();
            }
            // The first is what a plain `pnpm build` makes.
            for (preferred, release) in [(&real, false), (&proof, false), (&proof, true)] {
                let dir = build_data_dir(preferred, release, None);
                assert!(dir != legacy && dir != real, "{} opened {}", preferred.display(), dir.display());
                assert!(!database_path(&dir).exists());
                assert_eq!(dir, build_data_dir(preferred, release, Some(PathBuf::new())), "an empty variable names nothing");
                let named = root.path().join("named");
                assert_eq!(build_data_dir(preferred, release, Some(named.clone())), named);
            }
            // The released app goes on with what the user has, whatever the variable says.
            let own = if has_new { &real } else { &legacy };
            assert_eq!(&build_data_dir(&real, true, Some(root.path().join("named"))), own);
        }
        assert_ne!(build_data_dir(&real, false, None), build_data_dir(&proof, false, None));
    }

    #[test]
    fn only_the_release_workflow_makes_the_released_app() {
        let workflow = include_str!("../../../.github/workflows/release.yml");
        let build = workflow.split("tauri-apps/tauri-action").nth(1).unwrap().split("- name:").next().unwrap();
        assert!(build.contains("SUNEIRO_RELEASE_BUILD: \"1\""), "without it users would find an empty app");
        for scripts in [include_str!("../../../package.json"), include_str!("../../../apps/desktop/package.json"), include_str!("../../../.github/workflows/ci.yml")] {
            assert!(!scripts.contains("SUNEIRO_RELEASE_BUILD"));
        }
    }

    #[test]
    fn another_build_has_keychain_entries_of_its_own() {
        assert_eq!(service("cloud", true), "com.suneiro.desktop.cloud", "where users have their login");
        assert_eq!(service("cloud", false), "com.suneiro.desktop.cloud.dev");
        assert_eq!(keychain_service("mcp"), service("mcp", RELEASE));
    }

    #[test]
    fn this_build_is_not_the_released_one() {
        let root = tempfile::tempdir().unwrap();
        let _old = Store::open(&root.path().join("dev.runner.desktop/runner.sqlite")).unwrap();
        const { assert!(!RELEASE) };
        if std::env::var_os(DATA_DIR_VAR).is_none() {
            assert_eq!(app_data_dir(&root.path().join(RELEASED)), root.path().join("com.suneiro.desktop.dev"));
        }
    }

    #[test]
    fn existing_suneiro_database_takes_precedence() {
        let root = tempfile::tempdir().unwrap();
        let preferred = root.path().join("com.suneiro.desktop");
        let legacy = root.path().join("dev.runner.desktop");
        let _old = Store::open(&legacy.join("runner.sqlite")).unwrap();
        let _new = Store::open(&preferred.join("suneiro.sqlite")).unwrap();
        assert_eq!(data_dir(&preferred), preferred);
        let _same_dir_old = Store::open(&preferred.join("runner.sqlite")).unwrap();
        assert_eq!(database_path(&preferred), preferred.join("suneiro.sqlite"));
    }
}
