import * as nodemailer from "nodemailer";

export interface MailContent {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface SmtpConfig {
  user: string;
  pass: string;
  from: string;
}

type CreateTransport = (options: Record<string, unknown>) => {
  sendMail: (mail: Record<string, unknown>) => Promise<{ messageId?: string; response?: string }>;
};

/**
 * Direct SMTP delivery via Brevo. The Firebase "Trigger Email" extension
 * had a transport-initialization bug in v0.2.7/v0.2.8 (transport.sendMail
 * was undefined even on a fresh container), so this bypasses it entirely
 * and goes straight through nodemailer with credentials from Secret Mgr.
 */
export async function sendMailViaSmtp(
  mail: MailContent,
  config: SmtpConfig,
  createTransport: CreateTransport = nodemailer.createTransport as unknown as CreateTransport,
): Promise<void> {
  // Brevo: port 587 with STARTTLS (secure:false → upgrades after EHLO).
  console.log(
    `SMTP: connecting smtp-relay.brevo.com:587 as ${config.user} → ${mail.to}`,
  );
  const transport = createTransport({
    host: "smtp-relay.brevo.com",
    port: 587,
    secure: false,
    auth: { user: config.user, pass: config.pass },
    logger: true,
    debug: true,
  });
  const info = await transport.sendMail({
    from: config.from,
    to: mail.to,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
  });
  console.log(
    `SMTP success: messageId=${info.messageId} response=${info.response}`,
  );
}
