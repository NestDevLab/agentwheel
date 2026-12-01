#!/usr/bin/env python3
"""Qualify native Agentwheel revisioning in a disposable, non-application fixture."""

import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--agentwheel', default=shutil.which('agentwheel'))
    parser.add_argument('--receipt', type=Path, required=True)
    args = parser.parse_args()
    executable = Path(args.agentwheel or '').resolve()
    if not executable.is_file():
        parser.error('a qualified Agentwheel executable is required')
    git = shutil.which('git')
    strace = shutil.which('strace')
    if not git or not strace:
        parser.error('Git and strace are required')
    with tempfile.TemporaryDirectory(prefix='agentwheel-native-maintenance-') as directory:
        root = Path(directory)
        workspace, package, home, trace_bin = [root / name for name in ('workspace', 'package', 'home', 'bin')]
        for path in (workspace, package, home, trace_bin, root / 'template'):
            path.mkdir()
        trace = root / 'subprocess.jsonl'
        for name in ('git', 'syncwheel'):
            script = trace_bin / name
            script.write_text('#!' + sys.executable + '\nimport json, os, sys\n'
                              'with open(os.environ["MAINTENANCE_TRACE"], "a") as f:\n'
                              ' f.write(json.dumps({"program": ' + repr(name) + ', "argv": sys.argv[1:]}) + "\\n")\n'
                              + ('os.execv(' + repr(git) + ', [' + repr(git) + ', *sys.argv[1:]])\n'
                                 if name == 'git' else 'raise SystemExit(89)\n'))
            script.chmod(0o700)
        env = {key: value for key, value in os.environ.items()
               if not key.startswith(('GIT_', 'AGENTWHEEL_', 'SYNCWHEEL_'))}
        env.update(HOME=str(home), XDG_CONFIG_HOME=str(home / '.config'),
                   PATH=str(trace_bin) + os.pathsep + os.environ.get('PATH', os.defpath),
                   GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull,
                   GIT_TEMPLATE_DIR=str(root / 'template'), MAINTENANCE_TRACE=str(trace))

        def run(*argv):
            result = subprocess.run(argv, cwd=workspace, env=env, text=True,
                                    capture_output=True, timeout=120)
            if result.returncode:
                raise RuntimeError(f'{argv[0]} exited {result.returncode}: {result.stderr}')
            return result.stdout

        config = workspace / '.agentwheel/config.json'
        config.parent.mkdir()
        config.write_text(json.dumps({'schemaVersion': 4, 'fleetId': 'maintenance-fixture',
                                     'packages': [{'name': 'maintenance-fixture',
                                                   'source': str(package), 'driver': 'local',
                                                   'adapter': 'codex', 'mode': 'tracking',
                                                   'select': ['skills/maintenance-fixture']}],
                                     'mutationPolicy': {
            'reason': 'required', 'journal': 'required', 'revisioning': {
                'mode': 'commit-after-verify', 'allowNoCommitOverride': False,
                'reasonInCommit': 'full',
                'provider': {'kind': 'command', 'id': 'syncwheel', 'protocolVersion': 1,
                             'command': [str(trace_bin / 'syncwheel')],
                             'executableSha256': hashlib.sha256((trace_bin / 'syncwheel').read_bytes()).hexdigest(),
                             'trustBoundary': 'entrypoint', 'headLease': 'path-scoped'},
            },
        }}, indent=2) + '\n')
        skill = package / 'skills/maintenance-fixture/SKILL.md'
        skill.parent.mkdir(parents=True)
        skill.write_text('---\nname: maintenance-fixture\ndescription: Synthetic installation fixture.\n---\n\n# Fixture\n')
        (package / 'openpack.json').write_text(json.dumps({
            'schemaVersion': 2, 'name': 'fixture/native-maintenance', 'version': '1.0.0',
            'provides': [{'type': 'skills', 'path': 'skills'}],
        }))
        # Runtime output/ownership state are generated, not source revisions.
        (workspace / '.gitignore').write_text('.agents/\n.agentwheel/*.install-manifest.json\n')
        run('git', 'init', '-q', '-b', 'main')
        run('git', 'config', 'user.name', 'Fixture')
        run('git', 'config', 'user.email', 'fixture@example.invalid')
        (workspace / '.syncwheel').mkdir()
        (workspace / '.syncwheel/manifest.json').write_text('{}\n')
        run('git', 'add', '.agentwheel/config.json', '.gitignore', '.syncwheel/manifest.json')
        run('git', 'commit', '-qm', 'Initialize fixture')
        run(str(executable), '--no-update-check', 'fleet', 'register',
            'maintenance-fixture', '--root', str(workspace),
            '--required-package', 'maintenance-fixture')
        (workspace / '.git/hooks').mkdir(exist_ok=True)
        for name in ('pre-commit', 'reference-transaction'):
            hook = workspace / '.git/hooks' / name
            hook.write_text('#!/bin/sh\nexec ' + str(trace_bin / 'syncwheel') + '\n')
            hook.chmod(0o700)
        before_owner_head = run('git', 'rev-parse', 'HEAD').strip()
        owner_refs = run('git', 'for-each-ref', '--format=%(refname) %(objectname)')
        owner_index = (workspace / '.git/index').read_bytes()
        owner_config = config.read_bytes()
        source = root / 'source'
        run('git', 'clone', '--no-hardlinks', str(workspace), str(source))
        run('git', '-C', str(source), 'config', 'user.name', 'Fixture')
        run('git', '-C', str(source), 'config', 'user.email', 'fixture@example.invalid')
        native_config = source / '.agentwheel/config.json'
        proposed = json.loads(native_config.read_text())
        proposed['mutationPolicy']['revisioning']['provider'] = {
            'kind': 'git', 'id': 'git', 'protocolVersion': 1, 'headLease': 'path-scoped',
        }
        native_config.write_text(json.dumps(proposed, indent=2) + '\n')
        run('git', '-C', str(source), 'add', '.agentwheel/config.json')
        run('git', '-C', str(source), 'commit', '-qm', 'Review native maintenance source')
        before = run('git', '-C', str(source), 'rev-parse', 'HEAD').strip()
        command = [str(executable), '--no-update-check', '--reason', 'Qualify native maintenance',
                   '--maintenance-source', str(source), '--maintenance-revision', before,
                   'install', 'maintenance-fixture', '--adapter', 'codex',
                   '--fleet', 'maintenance-fixture', '--installation-type', 'local',
                   '--only-source', '--skill', 'maintenance-fixture']
        run(*command, '--dry-run')
        if run('git', '-C', str(source), 'rev-parse', 'HEAD').strip() != before:
            raise RuntimeError('plan changed HEAD')
        exec_trace = root / 'execve.log'
        # -s 0 suppresses argv/env strings; retain executable paths only.
        run(strace, '-f', '-e', 'trace=execve', '-s', '0', '-o', str(exec_trace), *command)
        after = run('git', '-C', str(source), 'rev-parse', 'HEAD').strip()
        installed = workspace / '.agents/skills/maintenance-fixture/SKILL.md'
        if not installed.is_file() or installed.read_bytes() != skill.read_bytes():
            raise RuntimeError('installed bytes do not match source')
        events = [json.loads(line) for line in trace.read_text().splitlines()]
        if any(event['program'] == 'syncwheel' for event in events):
            raise RuntimeError('circular Syncwheel invocation observed')
        executed_paths = re.findall(r'execve\("([^"]+)"', exec_trace.read_text())
        if any(Path(path).name.lower() in {'syncwheel', 'syncwheel.py', 'syncwheel-github'}
               for path in executed_paths):
            raise RuntimeError('Syncwheel executable observed in the process trace')
        if before == after:
            raise RuntimeError('native revision commit was not produced')
        manifests = list((workspace / '.agentwheel').glob('*.install-manifest.json'))
        if len(manifests) != 1:
            raise RuntimeError('expected one fixture ownership manifest')
        manifest = json.loads(manifests[0].read_text())
        owners = {item['workspaceOwner'] for item in manifest['entries']}
        if owners != {'workspace-root:' + str(workspace) + '|fleet-id:maintenance-fixture'}:
            raise RuntimeError('runtime ownership does not match the selected workspace')
        mutations = list((home / '.agentwheel/mutations/receipts').glob('*.json'))
        receipts = [json.loads(path.read_text()) for path in mutations]
        receipts = [item for item in receipts if item.get('workspaceRoot') == str(workspace)]
        if not receipts or any(item.get('provider', {}).get('kind') != 'git' for item in receipts):
            raise RuntimeError('effective mutation receipt is not native Git')
        run(*command, '--dry-run')
        if run('git', '-C', str(source), 'rev-parse', 'HEAD').strip() != after:
            raise RuntimeError('verification plan changed HEAD')
        if (run('git', 'rev-parse', 'HEAD').strip() != before_owner_head
                or run('git', 'for-each-ref', '--format=%(refname) %(objectname)') != owner_refs
                or (workspace / '.git/index').read_bytes() != owner_index
                or config.read_bytes() != owner_config):
            raise RuntimeError('managed owner source/ref/index/config changed')
        receipt = {'status': 'PASS', 'provider': 'git', 'isolated': True,
                   'managed_owner_source_unchanged': True,
                   'source_sha256': hashlib.sha256(skill.read_bytes()).hexdigest(),
                   'installed_sha256': hashlib.sha256(installed.read_bytes()).hexdigest(),
                   'before_head': before, 'after_head': after,
                   'syncwheel_calls': 0, 'workspace_owners': sorted(owners),
                   'effective_providers': [item['provider'] for item in receipts],
                   'execve_trace': exec_trace.read_text().splitlines(),
                   'subprocesses': events}
        args.receipt.parent.mkdir(parents=True, exist_ok=True)
        args.receipt.write_text(json.dumps(receipt, indent=2) + '\n')
        print(json.dumps({key: value for key, value in receipt.items()
                          if key not in {'subprocesses', 'execve_trace'}}))


if __name__ == '__main__':
    main()
