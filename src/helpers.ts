import type { NextFunction, Request, Response } from "express";
import type Database from "better-sqlite3";

export function requireAuth(request: Request, response: Response, next: NextFunction): void {
  if (!request.session.userId) {
    response.status(401).json({ error: "Anmeldung erforderlich." });
    return;
  }
  next();
}

export function requireAdmin(db: Database.Database) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (!request.session.userId) {
      response.status(401).json({ error: "Anmeldung erforderlich." });
      return;
    }
    const user = db.prepare("SELECT role FROM users WHERE id = ?").get(request.session.userId) as
      { role: string } | undefined;
    if (!user) {
      response.status(401).json({ error: "Sitzung ist nicht mehr gültig." });
      return;
    }
    if (user.role !== "admin") {
      response.status(403).json({ error: "Administratorrechte erforderlich." });
      return;
    }
    next();
  };
}

export function requireCsrf(request: Request, response: Response, next: NextFunction): void {
  if (!request.session.csrfToken || request.headers["x-csrf-token"] !== request.session.csrfToken) {
    response.status(403).json({ error: "Ungültiges oder fehlendes CSRF-Token." });
    return;
  }
  next();
}

export function countAdmins(db: Database.Database): number {
  return (db.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin'").get() as { count: number }).count;
}

export function invalidateUserSessions(db: Database.Database, userId: string): void {
  const sessions = db.prepare("SELECT sid, sess FROM sessions").all() as { sid: string; sess: string }[];
  const remove = db.prepare("DELETE FROM sessions WHERE sid = ?");
  for (const row of sessions) {
    const data = JSON.parse(row.sess) as { userId?: string };
    if (data.userId === userId) remove.run(row.sid);
  }
}

export function asyncRoute(handler: (request: Request, response: Response) => Promise<void>) {
  return (request: Request, response: Response, next: NextFunction): void => {
    void handler(request, response).catch(next);
  };
}

export function regenerateSession(request: Request): Promise<void> {
  return new Promise((resolve, reject) => request.session.regenerate((error) => error ? reject(error) : resolve()));
}

export function destroySession(request: Request): Promise<void> {
  return new Promise((resolve, reject) => request.session.destroy((error) => error ? reject(error) : resolve()));
}

export function routeId(request: Request, key: string): string {
  const id = request.params[key];
  if (typeof id !== "string") throw new Error("Ungültige Camp-ID.");
  return id;
}

export function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

export function isRealDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number);
  if (!year || !month || !day) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
