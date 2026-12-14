use serde::{Deserialize, Serialize};

/// Stable identifier for each application in the RapidRAW photography workflow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AppId {
    Ready,
    Select,
    Locate,
    Raw,
    Timelapse,
}

impl AppId {
    /// Returns the lowercase canonical key used in `config.json` and frontend assets.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Select => "select",
            Self::Locate => "locate",
            Self::Raw => "raw",
            Self::Timelapse => "timelapse",
        }
    }

    /// Returns the static registry definition for this app.
    pub fn definition(self) -> &'static AppDef {
        find_app(self)
    }
}

/// Static metadata for an ecosystem app; the single source of truth for URLs and binary names.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppDef {
    pub id: AppId,
    pub name: &'static str,
    pub get_url: Option<&'static str>,
    pub optional: bool,
    pub bundle_id: Option<&'static str>,
    pub flatpak_id: Option<&'static str>,
    pub exe_names: &'static [&'static str],
}

/// All ecosystem applications in workflow order.
pub const APPS: &[AppDef] = &[
    AppDef {
        id: AppId::Ready,
        name: "RapidReady",
        get_url: Some("https://rapidready.de/"),
        optional: false,
        bundle_id: Some("io.github.on370.rapidready"),
        flatpak_id: None,
        exe_names: &["RapidReady", "rapid-ready"],
    },
    AppDef {
        id: AppId::Select,
        name: "RapidSelect",
        get_url: Some("https://github.com/sebastian-xyz/rapidselect"),
        optional: false,
        bundle_id: None,
        flatpak_id: None,
        exe_names: &["RapidSelect", "rapidselect"],
    },
    AppDef {
        id: AppId::Locate,
        name: "RapidLocate",
        get_url: Some("https://github.com/sebastian-xyz/RapidLocate"),
        optional: true,
        bundle_id: None,
        flatpak_id: None,
        exe_names: &["RapidLocate", "rapidlocate-app"],
    },
    AppDef {
        id: AppId::Raw,
        name: "RapidRAW",
        get_url: Some("https://www.getrapidraw.com"),
        optional: false,
        bundle_id: Some("io.github.CyberTimon.RapidRAW"),
        flatpak_id: Some("io.github.CyberTimon.RapidRAW"),
        exe_names: &["RapidRAW", "rapidraw"],
    },
    AppDef {
        id: AppId::Timelapse,
        name: "RapidTimelapse",
        get_url: Some("https://github.com/crispin81/RapidTimelapse/releases"),
        optional: true,
        bundle_id: Some("com.chriscork.rrtimelapse"),
        flatpak_id: None,
        exe_names: &["RapidTimelapse", "rrtimelapse"],
    },
];

const KNOWN_SUFFIXES: &[&str] = &[".appimage", ".exe", ".app", ".bin", ".sh"];

/// Looks up the static registry entry for an `AppId`.
pub fn find_app(id: AppId) -> &'static AppDef {
    match id {
        AppId::Ready => &APPS[0],
        AppId::Select => &APPS[1],
        AppId::Locate => &APPS[2],
        AppId::Raw => &APPS[3],
        AppId::Timelapse => &APPS[4],
    }
}

/// Normalizes an application or file name to lowercase ASCII alphanumerics after stripping suffixes.
pub fn normalize_name(input: &str) -> String {
    let trimmed = input.trim();
    let lower = trimmed.to_ascii_lowercase();
    let stem = KNOWN_SUFFIXES
        .iter()
        .find_map(|suffix| lower.strip_suffix(suffix))
        .unwrap_or(&lower);

    stem.chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect()
}

/// Checks whether a filename or bundle name plausibly matches the given app definition.
pub fn matches_app_name(app: &AppDef, candidate_name: &str) -> bool {
    let normalized = normalize_name(candidate_name);
    if normalized.is_empty() {
        return false;
    }

    let app_norm = normalize_name(app.name);
    if normalized == app_norm || normalized.starts_with(&app_norm) {
        return true;
    }

    app.exe_names.iter().any(|exe| {
        let exe_norm = normalize_name(exe);
        !exe_norm.is_empty() && (normalized == exe_norm || normalized.starts_with(&exe_norm))
    })
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn registry_has_unique_ids_in_workflow_order() {
        let ids: Vec<AppId> = APPS.iter().map(|app| app.id).collect();
        assert_eq!(
            ids,
            vec![
                AppId::Ready,
                AppId::Select,
                AppId::Locate,
                AppId::Raw,
                AppId::Timelapse,
            ]
        );

        let unique_keys: HashSet<&str> = APPS.iter().map(|app| app.id.as_str()).collect();
        assert_eq!(unique_keys.len(), APPS.len());
    }

    #[test]
    fn find_app_matches_every_variant() {
        for app in APPS {
            assert_eq!(app.id.definition(), app);
            assert!(!app.name.is_empty());
            assert!(!app.exe_names.is_empty());
            if let Some(url) = app.get_url {
                assert!(url.starts_with("https://"), "URL must use HTTPS: {url}");
            }
        }
    }

    #[test]
    fn optional_flags_match_workflow_plan() {
        assert!(!find_app(AppId::Ready).optional);
        assert!(!find_app(AppId::Select).optional);
        assert!(find_app(AppId::Locate).optional);
        assert!(!find_app(AppId::Raw).optional);
        assert!(find_app(AppId::Timelapse).optional);
    }

    #[test]
    fn normalizes_and_matches_filenames() {
        assert_eq!(normalize_name("rapid-ready.exe"), "rapidready");
        assert_eq!(
            normalize_name("RapidRAW-1.4.2-x86_64.AppImage"),
            "rapidraw142x8664"
        );
        assert_eq!(normalize_name("RapidTimelapse.app"), "rapidtimelapse");

        let ready = find_app(AppId::Ready);
        assert!(matches_app_name(ready, "rapid-ready.exe"));
        assert!(matches_app_name(ready, "RapidReady"));
        assert!(!matches_app_name(ready, "notepad.exe"));
        assert!(!matches_app_name(ready, "   "));

        let raw = find_app(AppId::Raw);
        assert!(matches_app_name(raw, "RapidRAW-1.4.2-x86_64.AppImage"));
        assert!(!matches_app_name(raw, "darktable.AppImage"));

        let timelapse = find_app(AppId::Timelapse);
        assert!(matches_app_name(timelapse, "rrtimelapse"));
    }
}
