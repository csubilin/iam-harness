#!/usr/bin/env python3
"""Import a drawing or mining source into this platform's own document.

A deterministic app function: the publisher copies this file beside the two
import executables, and the published app runs it through ``python/bridge.py``
exactly like a frozen workflow.  No model is involved; the dialog supplies the
paths.

The importer writes ``<out>.report`` with key=value counts.  That sidecar is
the protocol (the vendor reader's stdout is not); it is read back and removed
the same way the Harness Import plugin does, so a failed run cannot report the
previous run's counts as its own.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path

DRAWING_SOURCES = {'.dwg', '.dxf'}
MINE_SOURCES = {'.dmb', '.dmf', '.dmg'}
PRODUCT_SUFFIX = {'.dwg': '.iamp', '.dxf': '.iamp', '.dmb': '.iamh'}
LOG_TAIL_LENGTH = 4000


class WorkflowError(RuntimeError):
    """The request cannot be answered with the files it supplied."""


def _app_root() -> Path:
    # <app>/workflows/<name>/workflow.py
    return Path(__file__).resolve().parents[2]


def _base_directory() -> Path:
    """Where a relative path the dialog takes is resolved: the app workspace."""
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
        raise WorkflowError('the importer is not installed beside this app: %s' % path)
    return path


def _tail(data: bytes) -> str:
    return data[-LOG_TAIL_LENGTH:].decode('utf-8', 'replace')


def _source_path(kwargs) -> Path:
    raw = kwargs.get('source')
    if not isinstance(raw, str) or not raw.strip():
        raise WorkflowError('source is required: the file to import')
    source = _path(raw)
    if not source.is_file():
        raise WorkflowError('there is no such source file: %s' % source)
    return source


def _part(kwargs):
    value = kwargs.get('part')
    if value is None or value == '':
        return None
    if value not in ('mining', 'drawing'):
        raise WorkflowError('part must be "mining" or "drawing", not %r' % (value,))
    return value


def _product(source: Path, part, kwargs):
    """The product path and the importer that writes it."""
    suffix = source.suffix.lower()
    if suffix in DRAWING_SOURCES:
        tool = 'IaxDrawingImportTool'
        extension = '.iamp'
        part = None
    elif suffix in MINE_SOURCES:
        tool = 'IamImportTool'
        extension = PRODUCT_SUFFIX.get(suffix)
        if extension is None:  # .dmf / .dmg carry both halves
            extension = '.iamp' if part == 'drawing' else '.iam'
    else:
        raise WorkflowError(
            'cannot import %s: expected .dwg, .dxf, .dmb, .dmf or .dmg' % source.name)
    given = kwargs.get('out')
    if given is not None and given != '':
        if not isinstance(given, str):
            raise WorkflowError('out, when given, must be a path')
        product = _path(given)
    else:
        # The Import plugin's naming rule: the source's directory and stem, and
        # a .dmg keeps its suffix so it cannot overwrite the .dmf import beside it.
        stem = source.name if suffix == '.dmg' else source.stem
        product = source.with_name(stem + extension)
    if not product.parent.is_dir():
        raise WorkflowError('the product directory does not exist: %s' % product.parent)
    return product, tool, part


def _read_report(report_path: Path):
    """The importer's key=value report, folded like the Import plugin does."""
    try:
        text = report_path.read_text(encoding='utf-8')
    except OSError:
        return None
    try:
        report_path.unlink()
    except OSError:
        pass
    report = {}
    counted = {'dropped': {}, 'lost': {}}
    for line in text.splitlines():
        key, separator, raw = line.partition('=')
        if not separator or not key:
            continue
        value = int(raw) if re.fullmatch(r'-?\d+', raw) else raw
        for group in ('dropped', 'lost'):
            prefix = group + '.'
            if key.startswith(prefix):
                if isinstance(value, int):
                    counted[group][key[len(prefix):]] = value
                break
        else:
            report[key] = value
    for group, entries in counted.items():
        if entries:
            report[group] = entries
    return report


def run(**kwargs):
    source = _source_path(kwargs)
    product, tool, part = _product(source, _part(kwargs), kwargs)
    command = [str(_executable(tool)), '--import', str(source), '--out', str(product)]
    if part is not None and tool == 'IamImportTool':
        command += ['--part', part]
    process = subprocess.run(
        command, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    report = _read_report(Path(str(product) + '.report'))
    if process.returncode != 0:
        # The vendor reader writes on its own schedule and encoding; the sidecar
        # is the protocol, and a failure may have left none, so the log tail is
        # the only diagnosis there is.
        log = _tail(process.stderr).strip() or _tail(process.stdout).strip()
        raise WorkflowError('the importer failed (exit %s). %s' % (process.returncode, log))
    if not product.is_file():
        raise WorkflowError('the importer reported success but wrote no product: %s' % product)
    return {
        'source': str(source),
        'out': str(product),
        'exit_code': process.returncode,
        'command': ' '.join(command),
        'report': report,
        'artifacts': [{
            'path': str(product),
            'bytes': product.stat().st_size,
            'role': 'document',
        }],
    }
