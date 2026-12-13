"""Export rollback source with unconfirmed signup expiry paused. Never deploys.

Run with the verified deployed SHA and a new output directory. Stop the
unpatched scheduler before rollback. Keep expiry paused until retained
owners and pending deletions have been reconciled.
"""
import argparse
from pathlib import Path
import subprocess
import tempfile

BASE = '9fb76e130df71d0a411de4d4397a44097c3f9568'
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('deployed_sha')
parser.add_argument('output', type=Path)
args = parser.parse_args()
if args.deployed_sha != BASE or args.output.exists():
    parser.error('Require the exact 202611301 SHA and a new output directory')

# Publish the source directory only after patching the pinned tree.
with tempfile.TemporaryDirectory(dir=args.output.parent) as temporary:
    source = Path(temporary) / 'source'
    source.mkdir()
    archive = Path(temporary) / 'base.tar'
    subprocess.run(['git', 'archive', '--output', archive.resolve(), BASE], cwd=Path(__file__).resolve().parents[1], check=True)
    subprocess.run(['tar', '-xf', archive.resolve(), '-C', source], check=True)
    accounts = source / 'apps/server/services/admin_accounts.js'
    original = accounts.read_text()
    start = original.index('\t// Deletes signups that never confirmed')
    end = original.index('\tstatic async personalDeletions(', start)
    accounts.write_text(original[:start] + """\t// Rollback freeze. This scheduler cannot recognize retained paid accounts.
\tstatic async expireUnconfirmed() { return { checked: 0, deleted: 0, kept: 0 }; }
""" + original[end:])
    subprocess.run(['node', '--check', accounts], check=True)
    source.rename(args.output)
