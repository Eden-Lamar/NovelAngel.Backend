const nodemailer = require("nodemailer");
const fs = require("fs");
const path = require("path");

// ---------------------------------------------------------------------------
// Logo setup
// Put your PNG at:  <this folder>/assets/logo.png
// Optional: set LOGO_URL in .env to use a hosted image instead of an attachment
// ---------------------------------------------------------------------------
const LOGO_PATH = process.env.LOGO_PATH || path.join(__dirname, "..", "assets", "logo.png");
const LOGO_URL = process.env.LOGO_URL || "";
const LOGO_CID = "novel-angel-logo";
const logoFileExists = fs.existsSync(LOGO_PATH);

if (!LOGO_URL && !logoFileExists) {
  console.warn(`[emailService] Logo not found at ${LOGO_PATH}. Emails will send without a logo.`);
}


// Configure the SMTP transporter
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT) || 587,
  secure: false,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
  tls: {
    rejectUnauthorized: process.env.NODE_ENV === "production" ? true : false,
  },
});

// Design tokens
const C = {
  bg: "#0A0C14",
  line: "#1F2335",
  gold: "#E4883E",
  headline: "#F5F2EA",
  text: "#EDEAE3",
  body: "#A4A8BD",
  muted: "#6C7188",
  faint: "#4A4F68",
};
const SANS = "Helvetica,Arial,sans-serif";
const SERIF = "Georgia,'Times New Roman',serif";

/**
 * Reusable Novel Angel email
 *
 * @param {string}  to
 * @param {string}  subject
 * @param {string}  [preheader]      Inbox preview text
 * @param {string}  [topLabel]       Small label top-right, e.g. "Account alert"
 * @param {string}  [eyebrow]        Small gold line above the headline
 * @param {string}  title            Headline
 * @param {string}  body             Body HTML (<p>, <strong>, <a> allowed)
 * @param {Array}   [details]        [{ label, value }] rows, e.g. device, code, expiry
 * @param {string}  [ctaText]
 * @param {string}  [ctaUrl]
 * @param {boolean} [showFeatures]   Adds the three-column "why Novel Angel" strip
 * @param {string}  [footnote]       Small text above the sign-off
 * @param {string}  [unsubscribeUrl]
 */
const sendEmail = async ({
  to,
  subject,
  preheader = "",
  topLabel = "",
  eyebrow = "",
  title,
  body,
  details = [],
  ctaText,
  ctaUrl,
  showFeatures = false,
  footnote = "If you didn’t request this, you can safely ignore this email.",
  unsubscribeUrl,
}) => {
  const domain = process.env.FRONTEND_USER_URL || "https://novelangel.com";
  const year = new Date().getFullYear();
  const unsubscribeBlock = unsubscribeUrl
    ? `&nbsp;&middot;&nbsp;<a href="${unsubscribeUrl}" style="color:${C.faint};text-decoration:underline;">Unsubscribe</a>`
    : "";

  const hasLogo = Boolean(LOGO_URL || logoFileExists);
  const logoSrc = LOGO_URL || `cid:${LOGO_CID}`;

  // ---- Header: logo (falls back to text if no logo is available) ----
  const logoBlock = hasLogo
    ? `<a href="${domain}" style="text-decoration:none;">
          <img src="${logoSrc}" alt="Novel Angel" width="100"
              style="display:block;width:100px;max-width:100px;height:auto;border:0;outline:none;">
        </a>`
    : `<span style="font-family:${SERIF};font-size:15px;letter-spacing:5px;text-transform:uppercase;color:${C.text};">
          Novel <span style="color:${C.gold};">Angel</span>
      </span>`;

  const topLabelBlock = topLabel
    ? `<td align="right" style="font-family:${SANS};font-size:11px;letter-spacing:2px;text-transform:uppercase;color:${C.muted};">${topLabel}</td>`
    : "";

  // ---- Optional sections ----
  const eyebrowBlock = eyebrow
    ? `<div style="font-family:${SANS};font-size:11px;letter-spacing:3px;text-transform:uppercase;color:${C.gold};padding-bottom:20px;">${eyebrow}</div>`
    : "";

  const detailsBlock = details.length
    ? `<tr>
        <td class="px" style="padding:20px 48px 0 48px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            ${details
      .map(
        (d, i) => `
            <tr>
              <td style="padding:16px 0;border-top:1px solid ${C.line};${i === details.length - 1 ? `border-bottom:1px solid ${C.line};` : ""}font-family:${SANS};font-size:13px;color:${C.muted};">${d.label}</td>
              <td align="right" style="padding:16px 0;border-top:1px solid ${C.line};${i === details.length - 1 ? `border-bottom:1px solid ${C.line};` : ""}font-family:${SANS};font-size:14px;color:${C.text};">${d.value}</td>
            </tr>`
      )
      .join("")}
          </table>
        </td>
      </tr>`
    : "";

  const ctaBlock =
    ctaText && ctaUrl
      ? `<tr>
          <td class="px" align="left" style="padding:36px 48px 0 48px;">
            <!--[if mso]>
            <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" href="${ctaUrl}" style="height:48px;v-text-anchor:middle;width:240px;" arcsize="12%" stroke="f" fillcolor="${C.gold}">
              <w:anchorlock/>
              <center style="color:${C.bg};font-family:Arial,sans-serif;font-size:13px;font-weight:bold;letter-spacing:2px;">${ctaText}</center>
            </v:roundrect>
            <![endif]-->
            <!--[if !mso]><!-- -->
            <a href="${ctaUrl}" style="display:inline-block;background:${C.gold};color:${C.bg};font-family:${SANS};font-size:13px;font-weight:bold;letter-spacing:2px;text-transform:uppercase;text-decoration:none;padding:16px 36px;border-radius:6px;">${ctaText}</a>
            <!--<![endif]-->
          </td>
        </tr>`
      : "";

  const featuresBlock = showFeatures
    ? `<tr>
        <td class="px" style="padding:48px 48px 0 48px;">
          <div style="height:1px;line-height:1px;font-size:0;background:${C.line};">&nbsp;</div>
          <h2 style="margin:32px 0 10px 0;font-family:${SERIF};font-size:22px;font-weight:normal;color:${C.headline};">Stories worth getting lost in</h2>
          <p style="margin:0 0 24px 0;font-family:${SANS};font-size:14px;line-height:1.7;color:${C.body};">
            Romance, fantasy, adventure, or thrilling plot twists, there is always another story waiting for you.
          </p>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              ${[
      ["01", "Endless stories", "Explore across every genre."],
      ["02", "New discoveries", "Find your next favourite read."],
      ["03", "Made for you", "A reading experience you’ll love."],
    ]
      .map(
        ([n, h, p]) => `
              <td width="33%" valign="top" style="padding-right:12px;">
                <div style="font-family:${SERIF};font-size:13px;color:${C.gold};padding-bottom:8px;">${n}</div>
                <div style="font-family:${SANS};font-size:14px;color:${C.text};padding-bottom:4px;">${h}</div>
                <div style="font-family:${SANS};font-size:12px;line-height:1.6;color:${C.muted};">${p}</div>
              </td>`
      )
      .join("")}
            </tr>
          </table>
        </td>
      </tr>`
    : "";

  const footnoteBlock = footnote
    ? `${footnote}<br><br>`
    : "";

  // ---- Template ----
  const htmlTemplate = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>${subject}</title>
<style>
  body { margin:0; padding:0; background:${C.bg}; }
  a { color:#38BDF8; text-decoration:underline; }
  @media only screen and (max-width:620px) {
    .container { width:100% !important; }
    .px { padding-left:28px !important; padding-right:28px !important; }
    .headline { font-size:30px !important; line-height:1.2 !important; }
  }
</style>
</head>
<body style="margin:0;padding:0;background:${C.bg};">

<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.bg};">${preheader}</div>

<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${C.bg}" style="background:${C.bg};">
<tr><td align="center" style="padding:0 0 48px 0;">

<table role="presentation" class="container" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:600px;">

  <!-- TOP BAR -->
  <tr>
    <td class="px" style="padding:28px 48px 22px 48px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td align="left">${logoBlock}</td>
          ${topLabelBlock}
        </tr>
      </table>
    </td>
  </tr>

  <!-- HAIRLINE -->
  <tr><td class="px" style="padding:0 48px;"><div style="height:1px;line-height:1px;font-size:0;background:${C.line};">&nbsp;</div></td></tr>

  <!-- MAIN CONTENT -->
  <tr>
    <td class="px" style="padding:44px 48px 0 48px;">
      ${eyebrowBlock}
      <h1 class="headline" style="margin:0 0 24px 0;font-family:${SERIF};font-size:38px;line-height:1.15;font-weight:normal;letter-spacing:-0.5px;color:${C.headline};">${title}</h1>
      <div style="font-family:${SANS};font-size:16px;line-height:1.75;color:${C.body};">${body}</div>
    </td>
  </tr>

  ${detailsBlock}
  ${ctaBlock}
  ${featuresBlock}

  <!-- SIGN-OFF -->
  <tr>
    <td class="px" style="padding:44px 48px 0 48px;font-family:${SANS};font-size:14px;line-height:1.7;color:${C.muted};">
      ${footnoteBlock}
      <span style="color:${C.body};">With care,</span><br>
      <span style="font-family:${SERIF};font-size:16px;color:${C.text};">The Novel Angel Team</span>
    </td>
  </tr>

  <!-- FOOTER -->
  <tr>
    <td class="px" style="padding:56px 48px 0 48px;">
      <div style="height:1px;line-height:1px;font-size:0;background:${C.line};">&nbsp;</div>
      <p style="margin:24px 0 10px 0;font-family:${SANS};font-size:12px;line-height:1.7;color:${C.muted};">
        <a href="${domain}" style="color:${C.body};text-decoration:none;">Open app</a>&nbsp;&nbsp;&nbsp;
        <a href="${domain}/contact-us" style="color:${C.body};text-decoration:none;">Support</a>&nbsp;&nbsp;&nbsp;
        <a href="${domain}/privacy" style="color:${C.body};text-decoration:none;">Privacy</a>
      </p>
      <p style="margin:0;font-family:${SANS};font-size:11px;line-height:1.8;color:${C.faint};">
        You’re receiving this because you have a Novel Angel account.${unsubscribeBlock}<br>
        &copy; ${year} Novel Angel
      </p>
    </td>
  </tr>

</table>

</td></tr>
</table>
</body>
</html>`;

  const mailOptions = {
    from: `"Novel Angel" <${process.env.EMAIL_FROM}>`,
    to,
    subject,
    html: htmlTemplate,
    // Only attach the logo when we are not using a hosted URL
    attachments:
      !LOGO_URL && logoFileExists
        ? [
          {
            filename: "logo.png",
            path: LOGO_PATH,
            cid: LOGO_CID,
            contentDisposition: "inline",
          },
        ]
        : [],
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log("Email sent:", info.messageId);
    return { success: true, messageId: info.messageId };
  } catch (error) {
    console.error("Error sending email:", error);
    return { success: false, error: error.message };
  }
};

module.exports = { sendEmail };