import { createTransport } from "nodemailer";

/** Sends plain text mail. Any server that speaks SMTP will do. */
export interface Mailer {
  send(mail: { to: string; subject: string; text: string }): Promise<void>;
}

/** Mail over SMTP, to the server `url` names, such as smtps://user:pass@host:465 or smtp://host:587. */
export function smtpMailer(url: string, from: string): Mailer {
  const transport = createTransport(url);
  return {
    async send({ to, subject, text }) {
      await transport.sendMail({ from, to, subject, text });
    },
  };
}
