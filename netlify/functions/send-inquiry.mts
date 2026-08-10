import type { Context } from "@netlify/functions";

// Handles submissions from contact.html's inquiry form. Routes to the
// correct inbox based on the topic the person selected — no single shared
// address, matching the art/stays split used everywhere else on the site.
//
// "art" -> art@nathanielfranklin.com (art pieces, prints, commissions,
//          gallery visits — every entry in the PIECES object on contact.html
//          is art-business context, so piece-prefilled inquiries land here)
// "stay" -> stays@nathanielfranklin.com
// "other" -> art@nathanielfranklin.com (default landing spot for anything
//            uncategorized; change this if you'd rather it default to stays@)

const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY as string; // already set — same one used by stays@ and art@
const ART_EMAIL = "art@nathanielfranklin.com";
const STAYS_EMAIL = "stays@nathanielfranklin.com";

interface InquiryBody {
  name: string;
  email: string;
  topic: "art" | "stay" | "other" | string;
  piece?: string;
  message: string;
}

function destinationFor(topic: string): { to: string; from: string } {
  if (topic === "stay") {
    return { to: STAYS_EMAIL, from: STAYS_EMAIL };
  }
  // "art" and "other" both land on art@ — see note above if "other"
  // should route somewhere else instead.
  return { to: ART_EMAIL, from: ART_EMAIL };
}

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  let body: InquiryBody;
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: "Invalid request." }), { status: 400 });
  }

  const { name, email, topic, piece, message } = body;

  if (!name || !email || !topic || !message) {
    return new Response(
      JSON.stringify({ error: "Please fill in your name, email, topic, and message." }),
      { status: 400 }
    );
  }

  const { to, from } = destinationFor(topic);
  const topicLabel = topic === "art" ? "The Art" : topic === "stay" ? "A Stay" : "Something Else";

  if (!SENDGRID_API_KEY) {
    console.error("send-inquiry: missing SENDGRID_API_KEY — message not sent.");
    return new Response(JSON.stringify({ error: "Something went wrong. Please try again." }), {
      status: 500,
    });
  }

  try {
    const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${SENDGRID_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: to }] }],
        from: { email: from, name: "Site Inquiry" },
        reply_to: { email, name },
        subject: `New inquiry — ${topicLabel}${piece ? ` — ${piece}` : ""}`,
        content: [
          {
            type: "text/plain",
            value:
              `New inquiry from the site.\n\n` +
              `Topic: ${topicLabel}\n` +
              (piece ? `Reference: ${piece}\n` : "") +
              `From: ${name} <${email}>\n\n` +
              `Message:\n${message}`,
          },
        ],
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error("send-inquiry: SendGrid error:", errText);
      return new Response(JSON.stringify({ error: "Something went wrong. Please try again." }), {
        status: 502,
      });
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("send-inquiry error:", err);
    return new Response(JSON.stringify({ error: "Something went wrong. Please try again." }), {
      status: 500,
    });
  }
};
