"""Windows/Mac M2 driver: every real GUI invocation is protected by lockf."""
import argparse
import base64
import subprocess
import sys
import re

from pathlib import Path

from mac_home import MAC_GUI_LOCK_SOURCE, mac_ssh, remote_mac_home

ROOT = Path(__file__).resolve().parents[2]
match = re.fullmatch(r'mycmux-wt-mac-([a-z0-9]+)-261003', ROOT.name)
assert match, ROOT
SEAT = match.group(1)
parser=argparse.ArgumentParser()
parser.add_argument('--mode',choices=['before','after'],required=True)
parser.add_argument('--case',default='crash')
parser.add_argument('--sample',type=int,default=1)
parser.add_argument('--build-head',required=True)
args=parser.parse_args()
ssh = mac_ssh()
home = remote_mac_home(ssh)
remote = home / "Developer" / ROOT.name
source=f'''
import json, os, subprocess
from pathlib import Path
{MAC_GUI_LOCK_SOURCE}
root=Path({str(remote)!r})
records=[json.loads(p.read_text()) for p in sorted((root/'tmp/robust-{SEAT}').glob('build-*.json'))]
records=[r for r in records if r['head'].startswith({args.build_head!r}) and r['exit']==0]
assert records, 'no successful build for requested HEAD'
build=records[-1]
command=mac_gui_command([
    'python3','scripts/e2e/mac_robust.py','--bundle',build['bundle'],
    '--mode',{args.mode!r},'--case',{args.case!r},'--sample',{str(args.sample)!r}])
print('LOCKED_M2_GUI',json.dumps(command),flush=True)
os.environ["MYCMUX_E2E_MAC_HOME"]={str(home)!r}
raise SystemExit(subprocess.run(command,cwd=root).returncode)
'''
payload=base64.b64encode(source.encode('utf-8')).decode('ascii')
command='python3 -c "import base64;exec(base64.b64decode(\''+payload+'\'))"'
raise SystemExit(subprocess.run([*ssh, command]).returncode)
