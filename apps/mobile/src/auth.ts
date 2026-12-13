import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import type { Tokens } from './types';
import { Native } from './native';
import { Preview } from './preview';
type Pending = { server: string; verifier: string; state: string; created: number; device?: string };
export class Auth {
 static callback = Preview.enabled ? `${location.origin}${import.meta.env.BASE_URL}oauth/callback` : 'com.typerelay.mobile://oauth/callback';
 static client = 'typerelay-mobile';
 static server = '';
 static lastServer = '';
 static tokens: Tokens | null = null;
 static refresh: Promise<Tokens> | null = null;
 static completing: Promise<void> | null = null;
 static handle: (url: string) => Promise<void> = async () => undefined;
 static androidAttempt: { state: string; cancelling: boolean; finish: () => void } | null = null;
 static onAndroidCancelAvailable: (available: boolean) => void = () => {};
 static completed = new Set<string>();
 static version = 0;
 static writes: Promise<unknown> = Promise.resolve();
 static assert(version: number) { if (version !== Auth.version) throw new Error('Connection changed; sign in again'); }
 static write<T>(version: number, action: () => Promise<T>): Promise<T> { const result = Auth.writes.then(() => { Auth.assert(version); return action(); }); Auth.writes = result.catch(() => undefined); return result; }
 static async revoke(server: string, tokens: Tokens) { return Preview.enabled ? Preview.request('/api/v2/connection', 'DELETE', undefined, tokens.access_token) : CapacitorHttp.delete({ url: `${server}/api/v2/connection`, headers: { Authorization: `Bearer ${tokens.access_token}`, 'X-TypeRelay-Sync-Protocol': '6' }, disableRedirects: true }); }
 static async initialize(onLogin: () => Promise<void>) {
  await SecureStorage.setKeyPrefix('typerelay_mobile_');
  Auth.server = await SecureStorage.get('server') as string || '';
  Auth.lastServer = await SecureStorage.get('lastServer') as string || Auth.server;
  const tokens = await SecureStorage.get('tokens') as Tokens | null;
  if (tokens) {
   try {
    // An older install can prove its identity with its existing device's refresh grant.
    const version = Auth.version;
    const current = tokens.user ? tokens : await Auth.renew(Auth.server, tokens, version);
    if (!Preview.enabled) await Native.call('check_binding', { server: Auth.server, account: current.account, user: current.user, legacy_refresh: !tokens.user });
    Auth.assert(version);
    if (current !== tokens) await Auth.save(current, version);
    else Auth.tokens = tokens;
   } catch (error) { Auth.onError(error); }
  }
  const handle = Auth.handle = async (url: string) => {
   if (!Auth.isCallback(url) || Auth.completed.has(url)) return;
   const attempt = Auth.androidAttempt;
   if (attempt && (attempt.cancelling || new URL(url).searchParams.get('state') !== attempt.state)) return;
   if (!Auth.completing) {
    if (attempt) Auth.onAndroidCancelAvailable(false);
    const completion = Auth.complete(url).then(async version => {
     Auth.assert(version); Auth.completed.add(url); await onLogin();
    }).finally(() => {
     if (Auth.completing === completion) Auth.completing = null;
     attempt?.finish();
    });
    Auth.completing = completion;
   }
   return Auth.completing;
  };
  if (Preview.enabled) {
   // A pending reconnect may be replacing an expired grant. Complete it before attempting a refresh.
   if (Auth.isCallback(location.href)) { await handle(location.href).catch(Auth.onError); history.replaceState(null, '', import.meta.env.BASE_URL); }
   else if (Auth.tokens) await Auth.access().catch(async error => { Auth.onError(error); await Auth.clear(); });
   return;
  }
  await App.addListener('appUrlOpen', event => { void handle(event.url).catch(Auth.onError); });
  const launch = await App.getLaunchUrl();
  if (launch?.url) await handle(launch.url).catch(Auth.onError);
 }
 static onError: (error: unknown) => void = console.error;
 static isCallback(value: string) { try { const url = new URL(value); if (Preview.enabled) return url.origin === location.origin && url.pathname === new URL(Auth.callback).pathname && !url.username && !url.password && !url.hash; return url.protocol === 'com.typerelay.mobile:' && url.hostname === 'oauth' && url.pathname === '/callback' && !url.port && !url.username && !url.password && !url.hash; } catch { return false; } }
 static normalize(value: string) { const url = new URL(value); if ((url.protocol !== 'https:' && !(Preview.enabled && url.protocol === 'http:' && url.origin === Preview.origin)) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Enter an HTTPS server origin without a path.'); return url.origin; }
 static random() { return Auth.base64(crypto.getRandomValues(new Uint8Array(48))); }
 static base64(bytes: Uint8Array) { return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,''); }
 static async begin(value: string, signup = false) {
  const version = Auth.version; const server = Auth.normalize(value); if (Preview.enabled && server !== Preview.origin) throw new Error('Use the configured development server.'); const verifier = Auth.random(); const state = Auth.random();
  const device = Auth.tokens?.device;
  if (Auth.tokens && (server !== Auth.server || !device || signup)) throw new Error('Sign out before switching users or accounts.');
  const challenge = Auth.base64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  await Auth.write(version, async () => { await SecureStorage.set('pending', { server, verifier, state, created: Date.now(), ...(device ? { device } : {}) }); Auth.assert(version); if (!Auth.tokens) { await SecureStorage.set('lastServer', server); Auth.assert(version); Auth.lastServer = server; } });
  const params = new URLSearchParams({ client_id: Auth.client, redirect_uri: Auth.callback, response_type: 'code', code_challenge_method: 'S256', code_challenge: challenge, state, client_type: 'mobile', os: Capacitor.getPlatform(), device_name: `TypeRelay ${Capacitor.getPlatform()}` });
  if (device) params.set('reconnect', '1');
  const url = signup ? `${server}/signup?${new URLSearchParams({ return_to: `/oauth/authorize?${params}` })}` : `${server}/oauth/authorize?${params}`;
  if (Preview.enabled) location.assign(url); else if (Capacitor.getPlatform() === 'ios') { const result = await Native.plugin.authenticate({ url, scheme: 'com.typerelay.mobile' }); if (result.url) await Auth.handle(result.url); } else await Auth.openAndroid(url, state, version);
 }
 static async openAndroid(url: string, state: string, version = Auth.version) {
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const { sdk } = await Native.plugin.androidVersion();
  // Earlier Android versions also report browserFinished when the tab is minimized.
  const listener = sdk >= 34 ? await Browser.addListener('browserFinished', finish) : null;
  const attempt = { state, cancelling: false, finish };
  const timeout = setTimeout(finish, 900000);
  try {
   Auth.assert(version); Auth.androidAttempt = attempt;
   Auth.onAndroidCancelAvailable(sdk < 34);
   await Promise.race([Browser.open({ url }).then(() => done), done]);
   // Closing the browser during callback processing can also fire browserFinished.
   await Auth.completing?.catch(() => undefined);
  } finally {
   clearTimeout(timeout);
   if (Auth.androidAttempt === attempt) { Auth.androidAttempt = null; Auth.onAndroidCancelAvailable(false); }
   await listener?.remove();
  }
 }
 static async cancelAndroidSignIn() {
  const attempt = Auth.androidAttempt;
  if (!attempt || attempt.cancelling || Auth.completing) return;
  attempt.cancelling = true;
  try {
   await Auth.write(Auth.version, () => SecureStorage.remove('pending'));
   attempt.finish();
  } catch (error) {
   attempt.cancelling = false;
   throw error;
  }
 }
 static async complete(value: string) {
  const version = Auth.version;
  if (!Auth.isCallback(value)) throw new Error('Invalid sign-in callback');
  const url = new URL(value); const pending = await SecureStorage.get('pending') as Pending | null;
  if (!pending || Date.now() - pending.created > 900000 || url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== pending.state) throw new Error('Sign-in expired or state mismatch. Sign in again.');
  if (url.searchParams.has('error')) throw new Error('Sign-in was cancelled.');
  if (url.searchParams.getAll('code').length !== 1) throw new Error('Missing sign-in code');
  Auth.assert(version); if (!Preview.enabled) await (Capacitor.getPlatform() === 'ios' ? Native.plugin.cancelAuthentication() : Browser.close()).catch(() => undefined); Auth.assert(version);
  const code = url.searchParams.get('code')!;
  if (!pending.device) return Auth.finish(pending, code, version);
  // Avoid rotating this grant while the reconnect exchange and local writes are in flight.
  if (Auth.refresh) await Auth.refresh.catch(() => undefined);
  Auth.assert(version);
  if (pending.server !== Auth.server || pending.device !== Auth.tokens?.device || !Auth.tokens.refresh_token) throw new Error('Connection changed. Sign in again.');
  const finish = Auth.finish(pending, code, version, Auth.tokens);
  const guard = finish.then(() => Auth.tokens!);
  Auth.refresh = guard;
  try { await guard; return await finish; }
  finally { if (Auth.refresh === guard) Auth.refresh = null; }
 }
 static async finish(pending: Pending, code: string, version: number, reconnect?: Tokens) {
  const tokens = await Auth.tokenRequest(pending.server, { grant_type: 'authorization_code', client_id: Auth.client, redirect_uri: Auth.callback, code_verifier: pending.verifier, code, ...(reconnect ? { reconnect_token: reconnect.refresh_token, reconnect_device: reconnect.device } : {}) }, version);
  let connectedVersion: number;
  try { connectedVersion = await Auth.write(version, async () => {
   const current = await SecureStorage.get('pending') as Pending | null;
   Auth.assert(version);
   if (current?.state !== pending.state) throw new Error('Sign-in expired or state mismatch. Sign in again.');
   const previousServer = Auth.server; const previousTokens = Auth.tokens || await SecureStorage.get('tokens') as Tokens | null; Auth.assert(version);
   try {
    if (!tokens.user) throw new Error('Update the server to verify your mobile account.');
    if (Auth.tokens && (pending.server !== Auth.server || tokens.account !== Auth.tokens.account || tokens.user !== Auth.tokens.user)) throw new Error('Sign out before switching users or accounts.');
    if (reconnect && tokens.device !== reconnect.device && tokens.replaced_device !== reconnect.device) throw new Error('Update the server to reconnect this device.');
    await SecureStorage.set('server', pending.server); Auth.assert(version);
    await SecureStorage.set('tokens', tokens as any); Auth.assert(version);
    await SecureStorage.remove('pending'); Auth.assert(version);
    // Persist credentials before pinning the native database to a first account.
    await Native.call('bind', { server: pending.server, account: tokens.account, user: tokens.user, ...(Preview.enabled ? { access_token: tokens.access_token } : {}) }); Auth.assert(version);
    Auth.tokens = tokens; Auth.server = pending.server; Auth.refresh = null; return ++Auth.version;
   } catch (error) {
    if (version === Auth.version) {
     if (previousTokens) await SecureStorage.set('tokens', previousTokens as any); else await SecureStorage.remove('tokens'); Auth.assert(version);
     if (previousServer) await SecureStorage.set('server', previousServer); else await SecureStorage.remove('server'); Auth.assert(version);
     await SecureStorage.remove('pending'); Auth.assert(version);
    }
    throw error;
   }
  }); } catch (error) { if (!reconnect || tokens.device !== reconnect.device) await Auth.revoke(pending.server, tokens).catch(() => undefined); throw error; }
  Auth.assert(connectedVersion); return connectedVersion;
 }
 static async tokenRequest(server: string, body: Record<string,string>, version: number | null) {
  const result = await (Preview.enabled ? Preview.request('/oauth/token', 'POST', body) : CapacitorHttp.post({ url: `${server}/oauth/token`, headers: { 'Content-Type': 'application/json' }, data: body, disableRedirects: true }));
  if (version !== null && version !== Auth.version && result.status === 200 && body.grant_type === 'authorization_code' && (!body.reconnect_device || body.reconnect_device !== result.data.device)) await Auth.revoke(server, result.data as Tokens).catch(() => undefined);
  // A signed-out device may refresh its captured grant only to finish cleanup.
  if (version !== null) Auth.assert(version);
  if (result.status !== 200) {
   if (version !== null && result.status === 401 && body.grant_type === 'refresh_token') await Auth.write(version, () => Native.call('suspend'));
   throw new Error(result.data?.error || 'Sign-in failed');
  }
  return { ...result.data, obtained_at: Date.now() } as Tokens;
 }
 static async save(tokens: Tokens, version = Auth.version) { await Auth.write(version, async () => { await SecureStorage.set('tokens', tokens as any); Auth.assert(version); Auth.tokens = tokens; }); }

 static async renew(server: string, previous: Tokens, version: number | null) {
  const tokens = await Auth.tokenRequest(server, { grant_type: 'refresh_token', client_id: Auth.client, refresh_token: previous.refresh_token }, version);
  if (!tokens.user || (previous.user && previous.user !== tokens.user) || previous.account !== tokens.account || !previous.device || previous.device !== tokens.device) throw new Error('Could not verify this device. Sign in again with the original account.');
  return tokens;
 }
 static async access(force = false) {
  const version = Auth.version;
  if (!Auth.tokens) throw new Error('Sign in first');
  if (!force && Date.now() < Auth.tokens.obtained_at + (Auth.tokens.expires_in - 60) * 1000) return Auth.tokens.access_token;
  if (!Auth.refresh) Auth.refresh = Auth.renew(Auth.server, Auth.tokens, version).then(async tokens => { await Auth.save(tokens, version); return tokens; }).finally(() => { if (version === Auth.version) Auth.refresh = null; });
  return (await Auth.refresh).access_token;
 }
 static async request(path: string, method: string, data?: unknown) {
  const version = Auth.version; const server = Auth.server;
  const send = async (force: boolean) => { const token = await Auth.access(force); Auth.assert(version); return Preview.enabled ? Preview.request(`/api/v2/${path}`, method, data, token) : CapacitorHttp.request({ url: `${server}/api/v2/${path}`, method, headers: { Authorization: `Bearer ${token}`, 'X-TypeRelay-Sync-Protocol': '6', 'Content-Type': 'application/json' }, data, disableRedirects: true }); };
  let response = await send(false); Auth.assert(version); if (response.status === 401) response = await send(true); Auth.assert(version);
  if (response.status < 200 || response.status >= 300) throw new Error(response.data?.error || 'Request failed'); return response.data;
 }
 static async clear() { const version = ++Auth.version; Auth.tokens = null; Auth.server = ''; Auth.refresh = null; Auth.completing = null; Auth.androidAttempt?.finish(); await Auth.write(version, async () => {
  const cleanup = await Promise.allSettled([SecureStorage.remove('tokens'), SecureStorage.remove('pending'), SecureStorage.remove('server'), ...(Auth.lastServer ? [SecureStorage.set('lastServer', Auth.lastServer)] : [])]);
  const failure = cleanup.find(result => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
 }); }
}
