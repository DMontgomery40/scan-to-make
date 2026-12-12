"""Launch the Mac bootstrap with a private Unix socket and no app, printer or LAN service."""
import argparse
import ctypes
import json
from pathlib import Path
import resource
import shutil
import subprocess
import tempfile
import time


def metrics(pid):
    # macOS sys/resource.h rusage_info_v2, and proc_info.h proc_fdinfo.
    lib = ctypes.CDLL('/usr/lib/libproc.dylib', use_errno=True)
    info = (ctypes.c_uint64 * 20)()
    if lib.proc_pid_rusage(pid, 2, ctypes.byref(info)):
        raise OSError(ctypes.get_errno(), 'proc_pid_rusage')
    files = ctypes.create_string_buffer(65536)
    size = lib.proc_pidinfo(pid, 1, 0, files, len(files))
    assert 0 < size < len(files)
    return dict(footprintMiB=info[9] / 2**20, rssMiB=info[8] / 2**20,
                fds=size // 8, interruptWakeups=info[5])


def cpu():
    children = resource.getrusage(resource.RUSAGE_CHILDREN)
    return (children.ru_utime + children.ru_stime) * 1000


def run(args, root, cycle):
    ready = root / 'ready'
    ready.unlink(missing_ok=True)
    start, used = time.monotonic(), cpu()
    process = subprocess.Popen([shutil.which('node'), root / 'agent.mjs', 'serve', '--owner-pipe'],
                               stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               env=dict(STM_STATE=str(root), HOME=str(root), SHELL='/bin/sh',
                                        SCAN_TO_MAKE_CLAUDE_PATH='/fixture/claude', PATH='/usr/bin:/bin'))
    try:
        while not ready.exists():
            assert process.poll() is None and time.monotonic() - start < 10, 'startup failed'
            time.sleep(.001)
        elapsed = (time.monotonic() - start) * 1000
        pids = {process.pid, int(ready.read_text())}
        before = [metrics(pid) for pid in pids]
        time.sleep(args.idle)
        after = [metrics(pid) for pid in pids]
        summary = {key: sum(sample[key] for sample in after) for key in after[0]}
        summary['interruptWakeups'] -= sum(sample['interruptWakeups'] for sample in before)
    finally:
        stop = time.monotonic()
        if process.poll() is None:
            process.terminate()
        process.wait(timeout=10)
        process.stdin.close()
    assert process.returncode == 0 and not (root / 'control.sock').exists()
    assert not list(root.glob('.control-*/.companion-instance-lock*'))
    print(json.dumps(dict(cycle=cycle, processes=len(pids), startupMs=elapsed, cpuMs=cpu() - used,
                          stopMs=(time.monotonic() - stop) * 1000, **summary)), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('agent', type=Path)
    parser.add_argument('dist', type=Path)
    parser.add_argument('--cycles', type=int, default=5)
    parser.add_argument('--idle', type=float, default=1)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(dir='/tmp', prefix='MacAgent-') as folder:
        root = Path(folder).resolve()
        shutil.copyfile(args.agent, root / 'agent.mjs')
        (root / "app-agent-enabled").touch()
        dist = root / 'Payload/source/services/companion/dist'
        dist.mkdir(parents=True)
        # Include the real import graph and socket ownership, with only a stub
        # status handler. Keep the same state folder for every restart.
        supervised = 'companion-runtime.js' in args.agent.read_text()
        script = f"""
          const fs = require('node:fs'), state = process.env.STM_STATE;
          async function serveCompanion(signal) {{
            const dist = {json.dumps(args.dist.resolve().as_uri())};
            await import(dist + '/local-control-services.js');
            const {{ startLocalControl }} = await import(dist + '/local-control.js');
            const server = await startLocalControl({{path:state+'/control.sock', dispatch:async () => ({{}})}});
            fs.writeFileSync(state+'/starting', String(process.pid));
            fs.renameSync(state+'/starting', state+'/ready');
            if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve));
            await server.close();
          }}
        """
        if supervised:
            (dist / 'companion-runtime.js').write_text(script + 'exports.serveCompanion = serveCompanion;')
        else:
            (dist / 'server-cli.js').write_text(script + """
              const owner = new AbortController();
              process.once('SIGTERM', () => owner.abort());
              serveCompanion(owner.signal);
            """)
        for cycle in range(args.cycles):
            run(args, root, cycle)


if __name__ == '__main__':
    main()
