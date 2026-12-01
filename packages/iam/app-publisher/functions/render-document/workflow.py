#!/usr/bin/env python3
"""Render one frame of a mining document to PNG, without a model.

A deterministic app function: the publisher copies this file beside the
platform's headless renderer (``IamNativeHeadlessMining``), and the published
app runs it through ``python/bridge.py`` exactly like a frozen workflow.

The renderer writes a binary P6 PPM; the conversion to PNG uses only the
standard library, so the app carries no image dependency.  The header is
parsed rather than assumed -- a failed render can leave a truncated file, and a
truncated file decoded as a frame would be reported as a good picture of noise.
"""

from __future__ import annotations

import math
import os
import shutil
import struct
import subprocess
import tempfile
import zlib
from pathlib import Path

DEFAULT_WIDTH = 1600
DEFAULT_HEIGHT = 900
MIN_SIZE = 64
VIEW_PRESETS = ('iso', 'top', 'front', 'side', 'section', 'current')
LOG_TAIL_LENGTH = 4000
PNG_SIGNATURE = b'\x89PNG\r\n\x1a\n'


class WorkflowError(RuntimeError):
    """The request cannot be answered with the file it supplied."""


def _app_root() -> Path:
    # <app>/workflows/<name>/workflow.py
    return Path(__file__).resolve().parents[2]


def _base_directory() -> Path:
    configured = os.environ.get('IAX_EXECUTION_WORKSPACE')
    if configured:
        return Path(configured)
    return _app_root() / 'workspace'


def _path(value: str) -> Path:
    path = Path(value).expanduser()
    if path.is_absolute():
        return path
    return (_base_directory() / path).resolve()


def _executable(stem: str) -> Path:
    name = stem + ('.exe' if os.name == 'nt' else '')
    path = _app_root() / name
    if not path.is_file():
        raise WorkflowError('the renderer is not installed beside this app: %s' % path)
    return path


def _tail(data: bytes) -> str:
    return data[-LOG_TAIL_LENGTH:].decode('utf-8', 'replace')


def _document_path(kwargs) -> Path:
    raw = kwargs.get('document')
    if not isinstance(raw, str) or not raw.strip():
        raise WorkflowError('document is required: the .iam/.iamh file to render')
    document = _path(raw)
    if not document.is_file():
        raise WorkflowError('there is no such document: %s' % document)
    return document


def _output_path(kwargs, document: Path) -> Path:
    given = kwargs.get('out')
    if given is not None and given != '':
        if not isinstance(given, str):
            raise WorkflowError('out, when given, must be a path')
        output = _path(given)
    else:
        output = document.with_name(document.stem + '.render.png')
    if not output.parent.is_dir():
        raise WorkflowError('the output directory does not exist: %s' % output.parent)
    return output


def _size(kwargs, name: str, default: int) -> int:
    value = kwargs.get(name)
    if value is None or value == '':
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise WorkflowError('%s must be a number' % name)
    # The dialog's optional number field starts at 0; a non-positive value is
    # "not given", not a request for a 0-pixel frame.
    if value <= 0:
        return default
    return max(MIN_SIZE, int(round(value)))


def _view(kwargs):
    value = kwargs.get('view')
    if value is None or value == '':
        return None
    if value not in VIEW_PRESETS:
        raise WorkflowError('view must be one of %s, not %r' % (', '.join(VIEW_PRESETS), value))
    # The renderer's section preset takes an index; the first section is what a
    # document's "section view" means.
    return 'section:0' if value == 'section' else value


def _png_chunk(kind: bytes, payload: bytes) -> bytes:
    return (struct.pack('>I', len(payload)) + kind + payload
            + struct.pack('>I', zlib.crc32(kind + payload) & 0xffffffff))


def _ppm_to_png(ppm: bytes):
    """(png bytes, width, height) for one binary P6 PPM frame, or a refusal."""
    if len(ppm) < 10 or ppm[:2] != b'P6':
        raise WorkflowError('not a P6 PPM: the first two bytes are not "P6"')
    offset = 2
    numbers = []
    while len(numbers) < 3:
        while offset < len(ppm) and ppm[offset:offset + 1] in b' \t\n\r':
            offset += 1
        if ppm[offset:offset + 1] == b'#':
            while offset < len(ppm) and ppm[offset:offset + 1] != b'\n':
                offset += 1
            continue
        start = offset
        while offset < len(ppm) and 0x30 <= ppm[offset] <= 0x39:
            offset += 1
        if start == offset:
            raise WorkflowError('malformed PPM header: a dimension is missing')
        numbers.append(int(ppm[start:offset]))
    if offset >= len(ppm) or ppm[offset:offset + 1] not in b' \t\n\r':
        raise WorkflowError('malformed PPM header: no whitespace after the maximum value')
    width, height, maximum = numbers
    if width <= 0 or height <= 0:
        raise WorkflowError('malformed PPM header: %dx%d is not a frame' % (width, height))
    if maximum != 255:
        raise WorkflowError('unsupported PPM maximum %d; expected 255' % maximum)
    stride = width * 3
    expected = stride * height
    pixels = ppm[offset + 1:offset + 1 + expected]
    if len(pixels) != expected:
        raise WorkflowError('truncated PPM: expected %d pixel bytes, found %d'
                            % (expected, len(pixels)))
    scanlines = b''.join(b'\x00' + pixels[row * stride:(row + 1) * stride]
                         for row in range(height))
    header = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    return (PNG_SIGNATURE + _png_chunk(b'IHDR', header)
            + _png_chunk(b'IDAT', zlib.compress(scanlines, 6))
            + _png_chunk(b'IEND', b'')), width, height


def run(**kwargs):
    document = _document_path(kwargs)
    output = _output_path(kwargs, document)
    width = _size(kwargs, 'width', DEFAULT_WIDTH)
    height = _size(kwargs, 'height', DEFAULT_HEIGHT)
    view = _view(kwargs)
    fit = kwargs.get('fit') is True
    executable = _executable('IamNativeHeadlessMining')
    scratch = tempfile.mkdtemp(prefix='.iam-render-', dir=str(output.parent))
    frame = Path(scratch) / 'frame.ppm'
    command = [str(executable), '--width', str(width), '--height', str(height)]
    if view is not None:
        command += ['--view', view]
    if fit:
        command += ['--fit']
    command += [str(document), '--out', str(frame)]
    try:
        process = subprocess.run(
            command, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if not frame.is_file():
            raise WorkflowError(
                'the renderer wrote no frame (exit %s): %s'
                % (process.returncode, _tail(process.stderr).strip()))
        png, actual_width, actual_height = _ppm_to_png(frame.read_bytes())
        try:
            output.write_bytes(png)
        except OSError as error:
            raise WorkflowError('cannot write %s: %s' % (output, error))
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    notes = []
    if process.returncode != 0:
        # A good frame with a bad exit is still a frame; the plugin states the
        # same rule, because the Windows build used to crash during teardown.
        notes.append('the renderer exited %s after writing the frame' % process.returncode)
    if (actual_width, actual_height) != (width, height):
        notes.append('frame is %dx%d, asked for %dx%d'
                     % (actual_width, actual_height, width, height))
    return {
        'document': str(document),
        'out': str(output),
        'width': actual_width,
        'height': actual_height,
        'exit_code': process.returncode,
        'command': ' '.join(command),
        'note': '; '.join(notes) or None,
        'stderr': _tail(process.stderr),
        'artifacts': [{
            'path': str(output),
            'bytes': len(png),
            'role': 'figure',
        }],
    }
