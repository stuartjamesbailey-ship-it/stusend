/* StuSend: email a file to a Send to Kindle address through the user's own mailbox (SMTP).
   The server is worked out from the sending address (Gmail, GMX) unless a custom one is given in Settings. */
const nodemailer = require('nodemailer');
const {UserError} = require('./extract');

const SIZE_LIMIT = 18 * 1024 * 1024;   // attachment size; base64 adds about a third, and Gmail/GMX cap messages around 20-25 MB

function server(creds){
  const addr = String(creds.gmailAddress || '').toLowerCase();
  const domain = addr.split('@')[1] || '';
  if (creds.smtpHost) return {provider:'custom', host:creds.smtpHost, port:Number(creds.smtpPort) || 587};
  if (/^(gmail|googlemail)\.com$/.test(domain)) return {provider:'gmail', host:'smtp.gmail.com', port:465};
  if (/^gmx\.(net|de|at|ch)$/.test(domain)) return {provider:'gmx', host:'mail.gmx.net', port:587};
  if (/^gmx\./.test(domain)) return {provider:'gmx', host:'mail.gmx.com', port:587};
  if (/^(outlook|hotmail|live|msn)\./.test(domain))
    throw new UserError("Outlook and Hotmail no longer let apps send with a password, so they can't be used. Try Gmail or GMX.");
  throw new UserError(`StuSend doesn't know the mail server for ${domain || 'that address'}. Fill in the SMTP server under Advanced in Settings.`);
}

function transport(creds){
  if (!creds.gmailAddress || !creds.gmailAppPassword) throw new UserError('Add your sending address and password in Settings first.');
  const s = server(creds);
  return {s, t:nodemailer.createTransport({host:s.host, port:s.port, secure:s.port === 465, requireTLS:s.port !== 465,
    auth:{user:creds.gmailAddress, pass:creds.gmailAppPassword}})};
}

const explain = (e, s) => {
  if (e instanceof UserError) return e;
  if (e && (e.code === 'EAUTH' || e.responseCode === 535 || e.responseCode === 534)){
    if (s && s.provider === 'gmail') return new UserError("Gmail wouldn't accept the login. Check the address and the 16-letter app password (not your normal password).");
    if (s && s.provider === 'gmx') return new UserError("GMX wouldn't accept the login. In GMX settings, turn on POP3 & IMAP access (it's off by default and can switch itself off). If you use two-factor login on GMX, use an application-specific password.");
    return new UserError("The mail server wouldn't accept the login. Check the address and password.");
  }
  if (e && e.responseCode === 552) return new UserError('The mail server says the file is too big to send.');
  if (e && (e.code === 'ESOCKET' || e.code === 'ECONNECTION' || e.code === 'ETIMEDOUT')) return new UserError(`Couldn't connect to the mail server${s ? ` (${s.host}:${s.port})` : ''}.`);
  return new UserError(`The mail server couldn't send it (${(e && (e.response || e.message)) || 'unknown error'}).`);
};

async function verify(creds){
  let s;
  try { const x = transport(creds); s = x.s; await x.t.verify(); return s; } catch(e){ throw explain(e, s); }
}

async function sendToKindle(creds, {to, subject, filename, buffer, contentType}){
  if (!to) throw new UserError('Add your Send to Kindle email address in Settings first.');
  if (buffer.length > SIZE_LIMIT) throw new UserError(`That's ${(buffer.length / 1048576).toFixed(1)} MB, too big to email. Try sending without pictures.`);
  let s;
  try {
    const x = transport(creds); s = x.s;
    await x.t.sendMail({
      from:creds.gmailAddress, to, subject:subject || filename,
      text:'Sent from StuSend.',
      attachments:[{filename, content:buffer, contentType}]
    });
  } catch(e){ throw explain(e, s); }
}

module.exports = {verify, sendToKindle, server};
