"""Read Codex JSONL and Zstandard rollouts without materializing chat text on disk."""
from contextlib import contextmanager
import os
from pathlib import Path
import stat

try:
    from compression import zstd
except ImportError:
    try:
        from backports import zstd
    except ImportError:
        zstd = None  # Source-only, older Python with no optional reader.


def compressed(path):
    return path.name.endswith('.jsonl.zst')


def paths(root, prefix='*'):
    # Ignore staging files (.tmp, .partial, etc.). A short-lived plain +
    # compressed pair is reconciled by native request / legacy counter IDs.
    for path in root.rglob(prefix + '.jsonl*'):
        if (path.name.endswith('.jsonl') or compressed(path)) and not path.is_symlink():
            yield path


def existing(path):
    """The state DB can keep the logical .jsonl path after Codex compresses it."""
    if path.is_file():
        return path
    alt = path.with_suffix('') if compressed(path) else Path(str(path) + '.zst')
    return alt if alt.is_file() else path


@contextmanager
def open_rollout(path):
    fd = os.open(path, os.O_RDONLY | getattr(os, 'O_NONBLOCK', 0) | getattr(os, 'O_NOFOLLOW', 0))
    with os.fdopen(fd, 'rb') as raw:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError('Not a regular transcript')
        if not compressed(path):
            yield raw, st
            return
        if zstd is None:
            raise OSError('Zstandard reader unavailable.')
        try:
            with zstd.ZstdFile(raw, mode='rb') as stream:
                yield stream, st
        except (zstd.ZstdError, EOFError) as exc:
            raise OSError('Incomplete or damaged Zstandard transcript.') from exc


def remaining(state, physical_size):
    cursor = state.get('cursor') or {}
    if cursor.get('compressed'):
        return max(0, cursor.get('logicalSize', 0) - cursor.get('offset', 0)) if state.get('limited') else 0
    return max(0, physical_size - cursor.get('offset', 0))


def frame_size(path):
    if zstd is None:
        return None
    try:
        with path.open('rb') as f:
            return zstd.get_frame_info(f.read(64)).decompressed_size
    except (OSError, ValueError, zstd.ZstdError):
        return None
