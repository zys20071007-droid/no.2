from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent

def resolve_path(path):
    """Resolve relative paths against project root, not cwd."""
    p = Path(path)
    return p if p.is_absolute() else PROJECT_ROOT / p
