import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { logAudit } from "./audit.js";
import type { Config } from "./config.js";
import { many, one, type Db } from "./db/db.js";

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

export class AuthError extends Error {}

export const ROLES = ["admin", "reviewer", "viewer"] as const;
export type Role = (typeof ROLES)[number];

export type User = { id: number; email: string; name: string; role: Role; active: boolean };
export type Session = { user: User; csrfToken: string; tokenHash: string };

export const SESSION_COOKIE = "le_session";
const SESSION_DAYS = 14;
const MIN_PASSWORD = 10;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, keyHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function checkPassword(password: string): void {
  if (password.length < MIN_PASSWORD) throw new AuthError(`Passwords need at least ${MIN_PASSWORD} characters.`);
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

// Creates the first admin from ADMIN_EMAIL / ADMIN_PASSWORD, only while there are no users.
export async function bootstrapAdmin(db: Db, config: Config): Promise<"created" | "exists" | "missing"> {
  const existing = await one<{ count: number }>(db, "SELECT count(*)::int AS count FROM users");
  if ((existing?.count ?? 0) > 0) return "exists";
  if (!config.adminEmail || !config.adminPassword) return "missing";
  checkPassword(config.adminPassword);
  await db.query("INSERT INTO users (email, name, role, password_hash) VALUES ($1, $2, 'admin', $3)", [
    config.adminEmail,
    config.adminName ?? config.adminEmail.split("@")[0],
    await hashPassword(config.adminPassword),
  ]);
  await logAudit(db, "system", "user.bootstrap_admin", null, { email: config.adminEmail });
  return "created";
}

// A few wrong passwords lock that email + address pair out for a while. Kept in memory: it only
// has to slow guessing down, and a restart clearing it is harmless.
const attempts = new Map<string, { count: number; first: number }>();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 8;

export async function login(db: Db, input: { email: string; password: string; ip: string }): Promise<{ token: string }> {
  const email = input.email.trim().toLowerCase();
  const key = `${email}|${input.ip}`;
  const now = Date.now();
  const record = attempts.get(key);
  if (record && now - record.first < WINDOW_MS && record.count >= MAX_ATTEMPTS) {
    throw new AuthError("Too many attempts. Wait 15 minutes and try again.");
  }

  const user = await one<{ id: number; password_hash: string | null; active: boolean }>(
    db,
    "SELECT id, password_hash, active FROM users WHERE email = $1",
    [email],
  );
  // An invited account has no password until its signup link is used.
  const ok = user?.password_hash ? await verifyPassword(input.password, user.password_hash) : false;
  if (!user || !ok || !user.active) {
    const base = record && now - record.first < WINDOW_MS ? record : { count: 0, first: now };
    attempts.set(key, { count: base.count + 1, first: base.first });
    await logAudit(db, "system", "login.failed", null, { email });
    throw new AuthError("That email and password do not match an active account.");
  }
  attempts.delete(key);

  const token = randomBytes(32).toString("hex");
  await db.query(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at)
     VALUES ($1, $2, $3, now() + ($4 || ' days')::interval)`,
    [hashToken(token), user.id, randomBytes(24).toString("hex"), String(SESSION_DAYS)],
  );
  await db.query("DELETE FROM sessions WHERE expires_at < now()");
  await logAudit(db, { id: user.id, email }, "login.ok", null, {});
  return { token };
}

export async function getSession(db: Db, token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const row = await one<User & { csrf_token: string }>(
    db,
    `SELECT u.id, u.email, u.name, u.role, u.active, s.csrf_token
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active`,
    [tokenHash],
  );
  if (!row) return null;
  const { csrf_token: csrfToken, ...user } = row;
  return { user, csrfToken, tokenHash };
}

export async function logout(db: Db, session: Session): Promise<void> {
  await db.query("DELETE FROM sessions WHERE token_hash = $1", [session.tokenHash]);
}

// Recorded at most every few minutes, so reading a page does not mean a write on every request.
export async function touchActive(db: Db, userId: number): Promise<void> {
  await db.query(
    "UPDATE users SET last_active_at = now() WHERE id = $1 AND (last_active_at IS NULL OR last_active_at < now() - interval '5 minutes')",
    [userId],
  );
}

export type TeamUser = User & {
  created_at: Date;
  last_active_at: Date | null;
  invited_by_name: string | null;
  // Invited, and has not set a password yet.
  pending: boolean;
};

export async function listUsers(db: Db): Promise<TeamUser[]> {
  return await many(
    db,
    `SELECT u.id, u.email, u.name, u.role, u.active, u.created_at, u.last_active_at, i.name AS invited_by_name,
            (u.password_hash IS NULL) AS pending
     FROM users u LEFT JOIN users i ON i.id = u.invited_by
     ORDER BY u.active DESC, lower(u.name), u.id`,
  );
}

export const INVITE_DAYS = 7;
export const RESET_HOURS = 24;

// A one-time link. Only its hash is stored, so the link cannot be read back out of the database.
async function newSetupToken(db: Db, userId: number, hours: number): Promise<string> {
  const token = randomBytes(32).toString("hex");
  await db.query(
    "UPDATE users SET setup_token_hash = $2, setup_expires_at = now() + ($3 || ' hours')::interval WHERE id = $1",
    [userId, hashToken(token), String(hours)],
  );
  return token;
}

export type SetupLink = { token: string; email: string; name: string; kind: "invite" | "reset" };

// Creates an account with no password and returns the signup link for an admin to pass on.
export async function inviteUser(db: Db, actor: User, input: { email: string; name: string; role: string }): Promise<SetupLink> {
  const email = input.email.trim().toLowerCase();
  const name = input.name.replace(/\s+/g, " ").trim();
  if (!name) throw new AuthError("Enter the person's name.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AuthError("Enter a valid email address.");
  if (!ROLES.includes(input.role as Role)) throw new AuthError("Choose a role.");
  return await db.tx(async (tx) => {
    if (await one(tx, "SELECT 1 FROM users WHERE email = $1", [email])) throw new AuthError("That email already has an account.");
    const row = await one<{ id: number }>(
      tx,
      "INSERT INTO users (email, name, role, invited_by) VALUES ($1, $2, $3, $4) RETURNING id",
      [email, name, input.role, actor.id],
    );
    const token = await newSetupToken(tx, row!.id, INVITE_DAYS * 24);
    await logAudit(tx, actor, "user.invited", null, { email, role: input.role });
    return { token, email, name, kind: "invite" as const };
  });
}

// A fresh link for an existing account: a new signup link for a pending invite, or a password
// reset. An earlier link stops working. The current password keeps working until the link is used.
export async function createPasswordLink(db: Db, actor: User, userId: number): Promise<SetupLink> {
  return await db.tx(async (tx) => {
    const target = await one<{ id: number; email: string; name: string; active: boolean; pending: boolean }>(
      tx,
      "SELECT id, email, name, active, (password_hash IS NULL) AS pending FROM users WHERE id = $1",
      [userId],
    );
    if (!target) throw new AuthError("That account does not exist.");
    if (!target.active) throw new AuthError("That account is inactive. Reactivate it first.");
    const kind = target.pending ? ("invite" as const) : ("reset" as const);
    const token = await newSetupToken(tx, target.id, target.pending ? INVITE_DAYS * 24 : RESET_HOURS);
    await logAudit(tx, actor, "user.password_link_created", null, { email: target.email, kind });
    return { token, email: target.email, name: target.name, kind };
  });
}

const tokenShape = (token: string) => /^[a-f0-9]{64}$/.test(token);

// Who a signup or reset link belongs to, or null when it is unknown, used, expired or inactive.
export async function getSetup(db: Db, token: string): Promise<{ email: string; name: string; pending: boolean } | null> {
  if (!tokenShape(token)) return null;
  return await one(
    db,
    `SELECT email, name, (password_hash IS NULL) AS pending FROM users
     WHERE setup_token_hash = $1 AND setup_expires_at > now() AND active`,
    [hashToken(token)],
  );
}

export async function completeSetup(db: Db, input: { token: string; password: string; confirm: string }): Promise<void> {
  await db.tx(async (tx) => {
    const user = tokenShape(input.token)
      ? await one<{ id: number; email: string }>(
          tx,
          "SELECT id, email FROM users WHERE setup_token_hash = $1 AND setup_expires_at > now() AND active FOR UPDATE",
          [hashToken(input.token)],
        )
      : null;
    if (!user) throw new AuthError("This link is no longer valid. Ask an admin for a new one.");
    if (input.password !== input.confirm) throw new AuthError("The two passwords do not match.");
    checkPassword(input.password);
    await tx.query("UPDATE users SET password_hash = $2, setup_token_hash = NULL, setup_expires_at = NULL WHERE id = $1", [
      user.id,
      await hashPassword(input.password),
    ]);
    await tx.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);
    await logAudit(tx, user, "user.password_set", null, {});
  });
}

// Changes a role, or deactivates / reactivates an account. Whatever is left out stays as it is.
export async function updateUser(db: Db, actor: User, input: { userId: number; role?: string; active?: boolean }): Promise<void> {
  if (input.role !== undefined && !ROLES.includes(input.role as Role)) throw new AuthError("Choose a role.");
  await db.tx(async (tx) => {
    const target = await one<User>(tx, "SELECT id, email, name, role, active FROM users WHERE id = $1", [input.userId]);
    if (!target) throw new AuthError("That account does not exist.");
    const role = input.role ?? target.role;
    const active = input.active ?? target.active;

    // The app must never be left with nobody able to approve or manage accounts.
    const losingAdmin = target.role === "admin" && target.active && (role !== "admin" || !active);
    if (losingAdmin) {
      const others = await one<{ count: number }>(
        tx,
        "SELECT count(*)::int AS count FROM users WHERE role = 'admin' AND active AND password_hash IS NOT NULL AND id <> $1",
        [target.id],
      );
      if ((others?.count ?? 0) === 0) throw new AuthError("This is the only active admin. Make someone else an admin first.");
    }

    await tx.query("UPDATE users SET role = $2, active = $3 WHERE id = $1", [target.id, role, active]);
    if (!active) {
      // A deactivated account is signed out everywhere, and an unused link to it stops working.
      await tx.query("DELETE FROM sessions WHERE user_id = $1", [target.id]);
      await tx.query("UPDATE users SET setup_token_hash = NULL, setup_expires_at = NULL WHERE id = $1", [target.id]);
    }
    await logAudit(tx, actor, "user.updated", null, { email: target.email, role, active });
  });
}

export async function changeOwnPassword(db: Db, session: Session, current: string, next: string): Promise<void> {
  const row = await one<{ password_hash: string | null }>(db, "SELECT password_hash FROM users WHERE id = $1", [session.user.id]);
  if (!row?.password_hash || !(await verifyPassword(current, row.password_hash))) throw new AuthError("The current password is wrong.");
  checkPassword(next);
  await db.query("UPDATE users SET password_hash = $2 WHERE id = $1", [session.user.id, await hashPassword(next)]);
  // Every other signed-in browser for this account is signed out.
  await db.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2", [session.user.id, session.tokenHash]);
  await logAudit(db, session.user, "user.password_changed", null, {});
}
