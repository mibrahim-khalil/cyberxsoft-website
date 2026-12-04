const dns = require("dns");
const ContactEnquiry = require("../models/ContactEnquiry");
const { sendEnquiryEmails } = require("../services/mailer");

const allowedServices = [
  "brand-strategy-digital-growth",
  "creative-media-design-animation",
  "ai-software-digital-solutions",
  "data-cybersecurity-digital-governance",
  "talent-augmentation-delivery-support",
  "not-sure-yet",
];

const allowedContactMethods = ["", "email", "phone", "whatsapp"];

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const cleanText = (value) => {
  if (typeof value !== "string") {
    return "";
  }
  return value.trim();
};

// =====================================
// SPAM LAYER 1: Known Disposable / Temp Mail Domains
// =====================================

const disposableDomains = [
  "mailinator.com",
  "tempmail.com",
  "temp-mail.org",
  "yopmail.com",
  "guerrillamail.com",
  "guerrillamail.info",
  "sharklasers.com",
  "trashmail.com",
  "throwaway.email",
  "10minutemail.com",
  "10minutemail.co",
  "getnada.com",
  "maildrop.cc",
  "fakeinbox.com",
  "dispostable.com",
  "mailnesia.com",
  "tempail.com",
  "emailondeck.com",
  "moakt.com",
  "spamgourmet.com",
  "trashmail.de",
  "discard.email",
  "mailcatch.com",
  "mytemp.email",
  "linshiyouxiang.net",
  "mohmal.com",
  "burnermail.io",
  "harakirimail.com",
  "mailsac.com",
  "tempmailaddress.com",
  "tempr.email",
  "dropmail.me",
  "courrieltemporaire.com",
  "temp-mail.io",
  "emailfake.com",
  "mailforspam.com",
  "spamfree24.org",
  "jetable.org",
  "jetable.com",
  "zoemail.com",
  "safetymail.info",
  "zoemail.net",
  "zt.pl",
  "e4ward.com",
  "cool.fr.nf",
  "jetable.fr.nf",
  "courriel.fr.nf",
  "moncourrier.fr.nf",
  "monemail.fr.nf",
  "monmail.fr.nf",
  "nospam.ze.tc",
  "speed.1s.fr",
  "courrielzero.net",
];

function isDisposableEmail(domain) {
  const value = domain.toLowerCase();
  // Matches the domain itself and any subdomain (abc.mailinator.com).
  return disposableDomains.some(
    (blocked) => value === blocked || value.endsWith(`.${blocked}`)
  );
}

// =====================================
// SPAM LAYER 2: Suspicious Link Counter
// =====================================

function countLinks(text) {
  const urlPattern = /https?:\/\/[^\s]+|www\.[^\s]+/gi;
  const matches = text.match(urlPattern) || [];
  return matches.length;
}

// =====================================
// SPAM LAYER 3: Spam Keyword Detector
//
// Business phrases that real clients use (seo service, wire transfer,
// click here, weight loss, bitcoin investment, work from home guaranteed)
// were removed after the pre-launch audit.
// =====================================

const spamKeywords = [
  "casino",
  "viagra",
  "cialis",
  "lottery",
  "you have won",
  "earn money fast",
  "crypto giveaway",
  "forex signals",
  "adult content",
  "porn",
  "nude",
  "free followers",
  "free likes",
  "free subscribers",
  "buy backlinks",
  "cheap seo",
  "loan offer",
  "instant cash",
  "guaranteed approval",
  "no credit check",
  "make money online",
  "get rich quick",
  "double your money",
  "investment opportunity guaranteed",
  "western union",
];

function hasSpamKeywords(message) {
  const lower = message.toLowerCase();
  return spamKeywords.some((keyword) => lower.includes(keyword));
}

// =====================================
// SPAM LAYER 4: DNS MX Record Check
//
// Only a clear "this domain does not exist / has no mail server"
// answer counts as suspicious. Timeouts and other DNS problems are
// treated as valid so a slow lookup never flags a real enquiry.
// =====================================

function verifyDomainMX(domain) {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      resolve(true);
    }, 3000); // 3 second timeout

    dns.resolveMx(domain, (err, addresses) => {
      clearTimeout(timeout);
      if (err) {
        resolve(!["ENOTFOUND", "ENODATA"].includes(err.code));
      } else {
        resolve(Array.isArray(addresses) && addresses.length > 0);
      }
    });
  });
}

// =====================================
// HUMAN CHECK: Cloudflare Turnstile
//
// Skipped when TURNSTILE_SECRET_KEY is not set
// (for example in local development).
// =====================================

const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

async function verifyTurnstile(token, remoteIp) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    return { ok: true, skipped: true };
  }

  if (typeof token !== "string" || !token || token.length > 2048) {
    return { ok: false, reason: "missing-token" };
  }

  try {
    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) {
      body.append("remoteip", remoteIp);
    }

    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(5000),
    });
    const result = await response.json();

    if (!result.success) {
      return {
        ok: false,
        reason: (result["error-codes"] || []).join(",") || "failed",
      };
    }

    const expectedHost = process.env.TURNSTILE_EXPECTED_HOSTNAME;
    if (expectedHost && result.hostname !== expectedHost) {
      return { ok: false, reason: `hostname ${result.hostname}` };
    }

    return { ok: true };
  } catch (error) {
    console.error("Turnstile verification error:", error.message);
    return { ok: false, reason: "verify-unavailable" };
  }
}

// =====================================
// MASTER SPAM CHECK FUNCTION
//
// Returns { isSpam, reason }.
// The result only LABELS an enquiry. It never stops the email.
// =====================================

async function detectSpam(fullName, workEmail, message) {
  const domain = workEmail.split("@")[1];

  if (isDisposableEmail(domain)) {
    return { isSpam: true, reason: "Disposable email domain" };
  }

  const linkCount = countLinks(message);
  if (linkCount > 3) {
    return { isSpam: true, reason: `Too many links in message (${linkCount})` };
  }

  if (hasSpamKeywords(message)) {
    return { isSpam: true, reason: "Spam keywords detected" };
  }

  const messageWords = message.replace(/\s+/g, "");
  const capsRatio =
    messageWords.length > 0
      ? (message.match(/[A-Z]/g) || []).length / messageWords.length
      : 0;

  if (capsRatio > 0.7 && messageWords.length > 20) {
    return { isSpam: true, reason: "Excessive uppercase (bot pattern)" };
  }

  const mxValid = await verifyDomainMX(domain);
  if (!mxValid) {
    return { isSpam: true, reason: "Email domain has no valid MX records" };
  }

  return { isSpam: false, reason: "Valid enquiry" };
}

// =====================================
// MAIN CONTROLLER
// =====================================

const createContactEnquiry = async (req, res) => {
  try {
    if (!req.body || typeof req.body !== "object") {
      return res.status(400).json({
        success: false,
        message: "Please send the enquiry as JSON.",
      });
    }

    const fullName = cleanText(req.body.fullName);
    const workEmail = cleanText(req.body.workEmail).toLowerCase();
    const company = cleanText(req.body.company);
    const phone = cleanText(req.body.phone);
    const service = cleanText(req.body.service);
    const message = cleanText(req.body.message);
    const preferredContactMethod = cleanText(req.body.preferredContactMethod);
    const privacyConsent = req.body.privacyConsent === true;

    // Honeypot
    if (cleanText(req.body.website)) {
      return res.status(201).json({
        success: true,
        message: "Thank you. Your enquiry has been received.",
      });
    }

    // Required fields
    if (!fullName || !workEmail || !message) {
      return res.status(400).json({
        success: false,
        message: "Full name, work email, and message are required.",
      });
    }

    if (fullName.length < 2 || fullName.length > 100) {
      return res.status(400).json({
        success: false,
        message: "Full name must be between 2 and 100 characters.",
      });
    }

    if (workEmail.length > 150 || !emailPattern.test(workEmail)) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid email address.",
      });
    }

    if (company.length > 150) {
      return res.status(400).json({
        success: false,
        message: "Company name is too long.",
      });
    }

    if (phone.length > 50) {
      return res.status(400).json({
        success: false,
        message: "Phone number is too long.",
      });
    }

    if (service && !allowedServices.includes(service)) {
      return res.status(400).json({
        success: false,
        message: "Please select a valid service.",
      });
    }

    if (message.length < 10 || message.length > 3000) {
      return res.status(400).json({
        success: false,
        message: "Message must be between 10 and 3000 characters.",
      });
    }

    if (!allowedContactMethods.includes(preferredContactMethod)) {
      return res.status(400).json({
        success: false,
        message: "Please select a valid contact method.",
      });
    }

    if (["phone", "whatsapp"].includes(preferredContactMethod) && !phone) {
      return res.status(400).json({
        success: false,
        message: "A phone number is required for phone or WhatsApp contact.",
      });
    }

    if (!privacyConsent) {
      return res.status(400).json({
        success: false,
        message:
          "Please accept the privacy consent before sending your enquiry.",
      });
    }

    // Human check (skipped when TURNSTILE_SECRET_KEY is not set)
    const human = await verifyTurnstile(req.body.turnstileToken, req.ip);

    if (!human.ok) {
      console.log(`[TURNSTILE FAILED] ${human.reason}`);
      return res.status(400).json({
        success: false,
        message:
          "The security check could not be completed. Please try again, or email info@cyberxsoft.net.",
      });
    }

    // Spam labelling (never blocks the email)
    const spamCheck = await detectSpam(fullName, workEmail, message);

    const enquiry = await ContactEnquiry.create({
      fullName,
      workEmail,
      company,
      phone,
      service,
      message,
      preferredContactMethod,
      privacyConsent: true,
      privacyConsentAt: new Date(),
      isSpam: spamCheck.isSpam,
      spamReason: spamCheck.reason,
      emailStatus: "pending",
    });

    // EVERY enquiry is emailed to the team. A suspicious one is tagged so
    // it can be checked, but it is never silently dropped.
    sendEnquiryEmails(enquiry, {
      possibleSpam: spamCheck.isSpam,
      spamReason: spamCheck.reason,
    })
      .then((result) =>
        ContactEnquiry.updateOne(
          { _id: enquiry._id },
          {
            emailStatus: result.status,
            emailError: (result.error || "").slice(0, 300),
          }
        )
      )
      .then(() => undefined)
      .catch((mailError) => {
        console.error("Contact email error:", mailError.message);
      });

    if (spamCheck.isSpam) {
      // Log the id and reason only, never the visitor's email or message.
      console.log(
        `[POSSIBLE SPAM] id=${enquiry._id} reason=${spamCheck.reason}`
      );
    }

    return res.status(201).json({
      success: true,
      message:
        "Thank you. Your enquiry has been received. A member of the CyberX Soft team will contact you using the details provided.",
      data: {
        id: enquiry._id,
        status: enquiry.status,
        createdAt: enquiry.createdAt,
      },
    });
  } catch (error) {
    if (error.name === "ValidationError") {
      return res.status(400).json({
        success: false,
        message: "Please check the submitted information.",
      });
    }

    console.error("Contact enquiry error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Something went wrong while submitting the enquiry.",
    });
  }
};

module.exports = {
  createContactEnquiry,
};