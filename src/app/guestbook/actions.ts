"use server";

import { sql } from "@vercel/postgres";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";

// Note: "use server" files may only export async functions, so these stay private.
const NAME_MAX_LENGTH = 50;
const MESSAGE_MAX_LENGTH = 500;

// Per-IP limit: at most this many signatures per window from one IP.
const PER_IP_LIMIT = 3;
// Site-wide limit: at most this many signatures per window in total, checked
// against the database (works across serverless instances, no migration needed).
const GLOBAL_LIMIT = 20;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

/*
 * Best-effort, in-memory per-IP limiter.
 *
 * Caveat: on Vercel each serverless/fluid instance has its own memory, and
 * instances are recycled, so this only limits a burst that lands on the same
 * instance. It is a speed bump, not a guarantee. The site-wide database check
 * below is the backstop. For a hard per-IP limit, add an `ip_hash` column to
 * the guestbook table (or use Vercel Firewall rate limiting / a KV store).
 */
const recentSubmissions = new Map<string, number[]>();

function isRateLimitedByIp(ip: string, now: number): boolean {
    const cutoff = now - RATE_LIMIT_WINDOW_MS;

    // Prune old entries so the map cannot grow without bound.
    if (recentSubmissions.size > 1000) {
        recentSubmissions.forEach((times, key) => {
            if (times.every((t) => t <= cutoff)) recentSubmissions.delete(key);
        });
    }

    const times = (recentSubmissions.get(ip) ?? []).filter((t) => t > cutoff);
    if (times.length >= PER_IP_LIMIT) {
        recentSubmissions.set(ip, times);
        return true;
    }
    times.push(now);
    recentSubmissions.set(ip, times);
    return false;
}

async function getClientIp(): Promise<string> {
    const h = await headers();
    // On Vercel, x-forwarded-for is set by the platform; the first entry is the client.
    const forwarded = h.get("x-forwarded-for")?.split(",")[0]?.trim();
    return forwarded || h.get("x-real-ip")?.trim() || "unknown";
}

export async function getGuestbookMessages() {
    try {
        const data = await sql`
      SELECT id, name, message, created_at
      FROM guestbook
      ORDER BY created_at DESC
    `;
        return data.rows;
    } catch (error) {
        console.error("Failed to fetch guestbook messages:", error);
        return [];
    }
}

type SignResult = { success: true } | { error: string };

export async function signGuestbook(formData: FormData): Promise<SignResult> {
    // Honeypot: real users never see or fill this field. Pretend success so
    // bots get no signal, but store nothing.
    const honeypot = formData.get("website");
    if (typeof honeypot === "string" && honeypot.trim() !== "") {
        return { success: true };
    }

    const rawName = formData.get("name");
    const rawMessage = formData.get("message");
    const name = typeof rawName === "string" ? rawName.trim() : "";
    const message = typeof rawMessage === "string" ? rawMessage.trim() : "";

    if (!name || !message) {
        return { error: "Name and message are required" };
    }
    if (name.length > NAME_MAX_LENGTH) {
        return { error: `Name must be ${NAME_MAX_LENGTH} characters or fewer` };
    }
    if (message.length > MESSAGE_MAX_LENGTH) {
        return { error: `Message must be ${MESSAGE_MAX_LENGTH} characters or fewer` };
    }

    const ip = await getClientIp();
    if (isRateLimitedByIp(ip, Date.now())) {
        return { error: "You're signing a bit fast. Please try again in a few minutes." };
    }

    try {
        const recent = await sql`
      SELECT COUNT(*)::int AS count
      FROM guestbook
      WHERE created_at > NOW() - INTERVAL '10 minutes'
    `;
        if ((recent.rows[0]?.count ?? 0) >= GLOBAL_LIMIT) {
            return { error: "The guestbook is busy right now. Please try again in a few minutes." };
        }

        await sql`
      INSERT INTO guestbook (name, message)
      VALUES (${name}, ${message})
    `;

        revalidatePath("/guestbook");
        return { success: true };
    } catch (error) {
        console.error("Failed to sign guestbook:", error);
        return { error: "Failed to save your message. Please try again later." };
    }
}
