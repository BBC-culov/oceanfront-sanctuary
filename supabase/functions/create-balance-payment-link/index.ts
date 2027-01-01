import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import Stripe from "https://esm.sh/stripe@18.5.0";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { resolveInitialLinkAmount } from "../_shared/manual-booking-pricing.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const supabaseClient = createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
    { global: { headers: { Authorization: req.headers.get("Authorization")! } } }
  );

  try {
    const authHeader = req.headers.get("Authorization")!;
    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: authError } = await supabaseClient.auth.getUser(token);
    if (authError || !user) throw new Error("Non autenticato");

    const serviceClient = createClient(
      Deno.env.get("SUPABASE_URL") ?? "",
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? ""
    );

    const { data: isAdmin } = await serviceClient.rpc("has_role", { _user_id: user.id, _role: "admin" });
    if (!isAdmin) throw new Error("Accesso non autorizzato");

    const body = await req.json();
    const { booking_id, action, payment_link } = body;
    if (!booking_id) throw new Error("ID prenotazione mancante");

    // Fetch booking
    const { data: booking, error: bookingError } = await serviceClient
      .from("bookings")
      .select("*")
      .eq("id", booking_id)
      .single();

    if (bookingError || !booking) throw new Error("Prenotazione non trovata");
    // Allow generating balance link for any active booking that still has a remaining balance
    const allowedStatuses = ["pending", "confirmed", "awaiting_verification", "paid"];
    if (!allowedStatuses.includes(booking.status)) {
      throw new Error(`Impossibile generare link per prenotazioni in stato "${booking.status}"`);
    }
    if (booking.amount_paid >= booking.total_price) throw new Error("La prenotazione è già stata saldata");

    const remainingAmount = booking.total_price - booking.amount_paid;
    // An unpaid pending booking still needs its first payment (deposit, custom deposit or full):
    // regenerating must charge that same amount, not the whole remaining balance.
    const isInitialPayment = booking.status === "pending" && Number(booking.amount_paid ?? 0) === 0;
    const initialType: "deposit" | "full" = booking.payment_type === "full" ? "full" : "deposit";
    const linkAmount = isInitialPayment
      ? resolveInitialLinkAmount(booking.payment_type, Number(booking.total_price), Number(booking.deposit_amount))
      : remainingAmount;

    // Get apartment name
    const { data: apt } = await serviceClient
      .from("apartments")
      .select("name")
      .eq("id", booking.apartment_id)
      .single();

    // Action: send_email — send payment link email to guest
    if (action === "send_email") {
      // Only send the link generated and stored server-side for this booking
      const storedLink = booking.balance_payment_url as string | null;
      if (!storedLink || !storedLink.startsWith("https://checkout.stripe.com/")) {
        throw new Error("Link di pagamento mancante");
      }
      if (payment_link && payment_link !== storedLink) {
        throw new Error("Link di pagamento non valido");
      }
      const safeLink = storedLink;

      const formatDate = (d: string) => {
        const date = new Date(d);
        return date.toLocaleDateString("it-IT", { day: "numeric", month: "long", year: "numeric" });
      };

      const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
      const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
      
      const emailRes = await fetch(`${supabaseUrl}/functions/v1/send-transactional-email`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${serviceRoleKey}`,
          "apikey": serviceRoleKey,
        },
        body: JSON.stringify({
          templateName: "balance-payment-request",
          recipientEmail: booking.guest_email,
          idempotencyKey: `balance-req-${booking_id}-${Date.now()}`,
          templateData: {
            guestName: booking.guest_name,
            apartmentName: apt?.name || "Appartamento",
            bookingCode: booking.booking_code,
            totalPrice: booking.total_price,
            amountPaid: booking.amount_paid,
            amountDue: linkAmount,
            isInitialPayment,
            checkIn: formatDate(booking.check_in),
            checkOut: formatDate(booking.check_out),
            paymentLink: safeLink,
          },
        }),
      });
      
      if (!emailRes.ok) {
        const errBody = await emailRes.text();
        console.error("Email send failed:", emailRes.status, errBody);
        throw new Error(`Invio email fallito: ${errBody}`);
      }
      await emailRes.json();

      return new Response(
        JSON.stringify({ ok: true }),
        { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
      );
    }

    // Default action: generate payment link
    const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") || "", {
      apiVersion: "2025-08-27.basil",
    });

    // Close the previous payment page of THIS booking (never one named by the request)
    const previousSessionId = booking.balance_session_id as string | null;
    if (previousSessionId) {
      try {
        await stripe.checkout.sessions.expire(previousSessionId);
      } catch (_) {
        // Already paid or expired: nothing to close.
      }
    }

    const customers = await stripe.customers.list({ email: booking.guest_email, limit: 1 });
    let customerId: string | undefined;
    if (customers.data.length > 0) {
      customerId = customers.data[0].id;
    }

    const ALLOWED_ORIGINS = ["https://gestione.bazhouse.com", "https://bazhouse.com", "https://www.bazhouse.com"];


    const reqOrigin = req.headers.get("origin");


    const origin = reqOrigin && ALLOWED_ORIGINS.includes(reqOrigin) ? reqOrigin : ALLOWED_ORIGINS[0];

    // Expire after 24 hours
    const expiresAt = Math.floor(Date.now() / 1000) + 24 * 60 * 60;

    const session = await stripe.checkout.sessions.create({
      customer: customerId,
      customer_email: customerId ? undefined : booking.guest_email,
      expires_at: expiresAt,
      line_items: [
        {
          price_data: {
            currency: "eur",
            unit_amount: Math.round(linkAmount * 100),
            product_data: isInitialPayment
              ? {
                  name: initialType === "full"
                    ? `Pagamento totale — ${apt?.name || "Prenotazione"}`
                    : `Caparra — ${apt?.name || "Prenotazione"}`,
                  description: `Prenotazione #${booking.booking_code}`,
                }
              : {
                  name: `Saldo — ${apt?.name || "Prenotazione"}`,
                  description: `Saldo rimanente prenotazione #${booking.booking_code}`,
                },
          },
          quantity: 1,
        },
      ],
      mode: "payment",
      success_url: `${origin}/prenotazione/${booking.id}?payment=${
        isInitialPayment ? `${initialType}_success` : "balance_success"
      }&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/prenotazione/${booking.id}`,
      metadata: isInitialPayment
        ? {
            booking_id: booking.id,
            booking_code: booking.booking_code,
            payment_type: initialType,
            source: "admin_manual",
          }
        : {
            booking_id: booking.id,
            booking_code: booking.booking_code,
            payment_type: "balance",
          },
    });

    // Save link info to booking for persistence
    await serviceClient.from("bookings").update({
      balance_payment_url: session.url,
      balance_session_id: session.id,
      balance_link_expires_at: expiresAt,
    } as any).eq("id", booking.id);

    return new Response(
      JSON.stringify({ url: session.url, expires_at: expiresAt, session_id: session.id, amount: linkAmount }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 }
    );
  } catch (error) {
    console.error("Error in create-balance-payment-link:", error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : "Errore sconosciuto" }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 500 }
    );
  }
});
