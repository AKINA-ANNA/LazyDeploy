export class AccountLinkError extends Error {}

export function normalizeEmail(value) {
  if (typeof value !== 'string') throw new TypeError('Enter a valid email address.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new TypeError('Enter a valid email address.');
  }
  return email;
}

export async function resolveFirebaseAccount(db, profile) {
  const email = normalizeEmail(profile.email);
  if (typeof profile.uid !== 'string' || !profile.uid || profile.emailVerified !== true) {
    throw new AccountLinkError('Confirm your email before signing in.');
  }

  const byFirebase = await db.prepare('SELECT * FROM users WHERE firebase_uid = ?')
    .bind(profile.uid)
    .first();
  const byEmail = await db.prepare('SELECT * FROM users WHERE email = ?')
    .bind(email)
    .first();

  if (byFirebase) {
    if (byFirebase.email !== email) {
      if (byEmail && byEmail.id !== byFirebase.id) {
        throw new AccountLinkError('This email is already linked to another account.');
      }
      await db.prepare('UPDATE users SET email = ?, email_verified = 1 WHERE id = ?')
        .bind(email, byFirebase.id)
        .run();
    }
    return { ...byFirebase, email, email_verified: 1 };
  }

  if (byEmail) {
    if (byEmail.firebase_uid && byEmail.firebase_uid !== profile.uid) {
      throw new AccountLinkError('This email is already linked to another email account.');
    }
    await db.prepare('UPDATE users SET firebase_uid = ?, email_verified = 1 WHERE id = ?')
      .bind(profile.uid, byEmail.id)
      .run();
    return { ...byEmail, firebase_uid: profile.uid, email_verified: 1 };
  }

  const user = {
    id: crypto.randomUUID(),
    email,
    email_verified: 1,
    firebase_uid: profile.uid,
    created_at: new Date().toISOString(),
  };
  await db.prepare(
    `INSERT INTO users (id, email, email_verified, firebase_uid, created_at)
     VALUES (?, ?, 1, ?, ?)`,
  )
    .bind(user.id, user.email, user.firebase_uid, user.created_at)
    .run();
  return user;
}

export async function resolveGoogleAccount(db, profile) {
  const email = normalizeEmail(profile.email);
  const byGoogle = await db.prepare('SELECT * FROM users WHERE google_sub = ?').bind(profile.sub).first();
  const byEmail = await db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();

  if (byGoogle) {
    if (byGoogle.email && byGoogle.email !== email) return byGoogle;
    if (byEmail && byEmail.id !== byGoogle.id) {
      if (byEmail.google_sub && byEmail.google_sub !== profile.sub) {
        throw new AccountLinkError('This email is already linked to another Google account.');
      }
      await db.batch([
        db.prepare('UPDATE saved_reports SET user_id = ? WHERE user_id = ?').bind(byEmail.id, byGoogle.id),
        db.prepare('DELETE FROM email_tokens WHERE user_id = ?').bind(byGoogle.id),
        db.prepare('DELETE FROM users WHERE id = ?').bind(byGoogle.id),
        db.prepare('UPDATE users SET google_sub = ?, email_verified = 1 WHERE id = ?')
          .bind(profile.sub, byEmail.id),
      ]);
      return { ...byEmail, email, email_verified: 1 };
    }
    if (!byGoogle.email) {
      await db.prepare('UPDATE users SET email = ?, email_verified = 1 WHERE id = ?')
        .bind(email, byGoogle.id)
        .run();
    }
    return { ...byGoogle, email: byGoogle.email ?? email, email_verified: 1 };
  }

  if (byEmail) {
    if (byEmail.google_sub && byEmail.google_sub !== profile.sub) {
      throw new AccountLinkError('This email is already linked to another Google account.');
    }
    await db.prepare('UPDATE users SET google_sub = ?, email_verified = 1 WHERE id = ?')
      .bind(profile.sub, byEmail.id)
      .run();
    return { ...byEmail, email, email_verified: 1 };
  }

  const user = {
    id: crypto.randomUUID(),
    email,
    email_verified: 1,
    google_sub: profile.sub,
    created_at: new Date().toISOString(),
  };
  await db.prepare(
    `INSERT INTO users (id, email, email_verified, google_sub, created_at)
     VALUES (?, ?, 1, ?, ?)`,
  )
    .bind(user.id, user.email, user.google_sub, user.created_at)
    .run();
  return user;
}
