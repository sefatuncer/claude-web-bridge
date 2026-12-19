import { execFile } from 'node:child_process';

// A setting or token the user keeps as a Windows user variable. It is read
// from this process's environment, or else from the registry, so a variable
// set after the agent session started works without a restart. The value is
// never logged or returned to the agent.
export function userVar(name) {
  if (process.env[name] != null && process.env[name] !== '') return Promise.resolve(process.env[name]);
  if (process.platform !== 'win32' || process.env.WEB_BRIDGE_NO_REGISTRY === '1') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('reg', ['query', 'HKCU\\Environment', '/v', name], { windowsHide: true, timeout: 5000 }, (err, out) => {
      if (err) return resolve(null);
      const m = String(out).match(new RegExp(`${name}\\s+REG_(?:EXPAND_)?SZ\\s+(\\S+)`));
      resolve(m ? m[1] : null);
    });
  });
}
