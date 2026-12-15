"""Host UI preferences. The startup error path must work even without Qt."""
import json
from pathlib import Path
import tempfile


LANGUAGES = {"en": "English", "zh-Hans": "简体中文", "zh-Hant": "繁體中文"}


def translate(language, catalog, source, **values):
    """Translate a known template before inserting paths, addresses or diagnostic text."""
    pair = catalog.get(source)
    if pair and language in ("en", "zh-Hant"):
        source = pair[0 if language == "en" else 1]
    return source.format(**values) if values else source


def system_language():
    """Match Desktop's first non-empty system UI language, including regional Chinese."""
    try:
        from PySide6.QtCore import QLocale
        tags = QLocale.system().uiLanguages()
    except (ImportError, OSError, RuntimeError):
        # A failed Qt import can still be reported through the Windows message box.
        import ctypes
        import locale
        try:
            tags = [locale.windows_locale.get(ctypes.windll.kernel32.GetUserDefaultUILanguage(), "")]
        except (AttributeError, OSError):
            tags = []
    for tag in tags:
        if tag.lower().startswith("zh"):
            parts = tag.upper().replace("_", "-").split("-")
            return "zh-Hant" if any(p in parts for p in ("HANT", "TW", "HK", "MO")) else "zh-Hans"
        if tag:
            return "en"
    return "en"


def load_language(path):
    try:
        with Path(path).open("rb") as source:
            data = source.read(4097)
        # Same preference read boundary as desktop/preferences.py.
        if len(data) <= 4096:
            config = json.loads(data)
            language = config.get("language") if isinstance(config, dict) else None
            if isinstance(language, str) and language in LANGUAGES:
                return language
    except (OSError, ValueError, RecursionError):
        pass
    return system_language()


def save_language(path, language):
    if language not in LANGUAGES:
        raise ValueError("Unsupported Host language")
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix="host-ui-", suffix=".tmp", delete=False) as out:
            temporary = Path(out.name)
            json.dump({"language": language}, out)
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
