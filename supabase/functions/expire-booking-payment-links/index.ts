// Called by the database when a booking is cancelled.
// Closes the Stripe payment pages still open for that booking so nobody can pay afterwards.
import Stripe from "https://esm.sh/stripe@18.5.0";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { z } from "npm:zod@3.23.8";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const BodySchema = z.object({ booking_id: z.string().uuid() });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json(405, { error: "Method not allowed" });

  // No caller identity is needed: the only effect is closing the payment pages of a booking
  // that is ALREADY cancelled, and the answer is the same whatever the booking is.
  try {
    const parsed = BodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return json(400, { error: parsed.error.flatten().fieldErrors });
    const { booking_id } = parsed.data;

    const db = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    );
    const { data: booking } = await db
      .from("bookings")
      .select("id, status, balance_session_id, modification_session_id")
      .eq("id", booking_id)
      .maybeSingle();
    if (!booking || booking.status !== "cancelled") return json(200, { ok: true });

    const stripeKey = Deno.env.get("STRIPE_SECRET_KEY");
    if (!stripeKey) return json(500, { error: "Server configuration error" });
    const stripe = new Stripe(stripeKey, { apiVersion: "2025-08-27.basil" });

        for (const sid of [booking.balance_session_id, booking.modification_session_id]) {
      if (!sid) continue;
      try {
        await stripe.checkout.sessions.expire(sid);
      } catch (_) {
        // Already paid, expired or unknown: nothing left to close.
      }
    }

    await db.from("bookings").update({
      balance_payment_url: null,
      balance_session_id: null,
      balance_link_expires_at: null,
      modification_payment_url: null,
      modification_session_id: null,
      modification_link_expires_at: null,
    }).eq("id", booking_id).eq("status", "cancelled");

    return json(200, { ok: true });
  } catch (err) {
    console.error("[expire-booking-payment-links] failed:", err instanceof Error ? err.message : "unknown");
    return json(500, { error: "Internal error" });
  }
});
