/* StuSend: email a file to a Send to Kindle address through the user's own Gmail (app password). */
const nodemailer = require('nodemailer');
const {UserError} = require('./extract');

const GMAIL_LIMIT = 24 * 1024 * 1024;   // Gmail refuses messages over 25 MB including encoding overhead

function transport({gmailAddress, gmailAppPassword}){
  if (!gmailAddress || !gmailAppPassword) throw new UserError('Add your Gmail address and app password in Settings first.');
  return nodemailer.createTransport({host:'smtp.gmail.com', port:465, secure:true, auth:{user:gmailAddress, pass:gmailAppPassword}});
}

const explain = e => {
  if (e instanceof UserError) return e;
  if (e && (e.code === 'EAUTH' || e.responseCode === 535)) return new UserError("Gmail wouldn't accept the login. Check the address and the 16-letter app password (not your normal password).");
  if (e && e.responseCode === 552) return new UserError('Gmail says the file is too big to send.');
  return new UserError(`Gmail couldn't send it (${(e && (e.response || e.message)) || 'unknown error'}).`);
};

async function verify(creds){
  try { await transport(creds).verify(); } catch(e){ throw explain(e); }
}

async function sendToKindle(creds, {to, subject, filename, buffer, contentType}){
  if (!to) throw new UserError('Add your Send to Kindle email address in Settings first.');
  if (buffer.length * 1.37 > GMAIL_LIMIT) throw new UserError(`That's ${(buffer.length / 1048576).toFixed(1)} MB, too big to email through Gmail. Try sending without pictures.`);
  try {
    await transport(creds).sendMail({
      from:creds.gmailAddress, to, subject:subject || filename,
      text:'Sent from StuSend.',
      attachments:[{filename, content:buffer, contentType}]
    });
  } catch(e){ throw explain(e); }
}

module.exports = {verify, sendToKindle};
