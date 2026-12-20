/**
 * Session functions (`session_start()` & friends).
 */

import { toStr } from '../values.js';

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  def('session_start', () => {
    rt.session_start();
    return true;
  });

  def('session_id', (id = null) => (id === null ? rt.session_id() : rt.session_id(toStr(id))));
  def('session_status', () => rt.session_status());
  def('session_regenerate_id', (deleteOld = true) => rt.session_regenerate_id(Boolean(deleteOld)));
  def('session_destroy', () => rt.session_destroy());
  def('session_write_close', () => rt.session_write_close());
  def('session_unset', () => {
    for (const key of Object.keys(rt.$_SESSION)) delete rt.$_SESSION[key];
    return true;
  });
  def('session_name', (name = null) => (name === null ? rt.sessionManager.name : (rt.sessionManager.name = toStr(name))));
  def('session_save_path', (savePath = null) => (savePath === null ? rt.sessionManager.savePath : (rt.sessionManager.savePath = toStr(savePath))));
  def('session_get_cookie_params', () => ({
    lifetime: 0,
    path: '/',
    domain: '',
    secure: false,
    httponly: rt.config.bool('session.cookie_httponly'),
    samesite: String(rt.config.get('session.cookie_samesite') || 'Lax'),
  }));
  def('session_set_cookie_params', (params) => {
    if (typeof params === 'object' && params !== null) {
      if (params.httponly !== undefined) rt.config.set('session.cookie_httponly', params.httponly ? 'On' : 'Off');
      if (params.samesite !== undefined) rt.config.set('session.cookie_samesite', params.samesite);
    }
    return true;
  });
}
