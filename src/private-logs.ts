// Private (incognito) chats keep no text anywhere, logs included. logError drops error text in a private scope.
import { AsyncLocalStorage } from "node:async_hooks";
import { INCOGNITO_SERVER, isIncognitoChannel } from "./personal.js";

const scope = new AsyncLocalStorage<true>();

/** Runs fn in a private scope. Async work that fn starts stays in the scope. */
export function runPrivate<T>(fn: () => T): T { return scope.run(true, fn); }

export function inPrivate(): boolean { return scope.getStore() === true; }

/** True for INCOGNITO_SERVER or an incognito channel. */
export function isPrivateContext(context: { server?: unknown; channel?: unknown }): boolean {
  return context.server === INCOGNITO_SERVER || (typeof context.channel === "string" && isIncognitoChannel(context.channel));
}
