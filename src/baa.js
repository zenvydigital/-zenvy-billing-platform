'use strict';

/**
 * HIPAA Business Associate Agreement + Terms of Service (Pass 21).
 *
 * The text the clinic signs before live Stedi billing is unlocked.
 * TERMS_VERSION 'v1' is the text in BAA-TERMS.md at the repo root —
 * the two must stay identical (the test asserts the key sentences
 * in both). The three sentences that matter most:
 *   - the clinic is SOLELY legally responsible for the accuracy of
 *     its medical claims;
 *   - consumed claim credits are NON-REFUNDABLE;
 *   - Zenvy Digitals is the SOFTWARE provider, not the billing
 *     provider of record.
 * The signature is a 1-click e-signature (typed name + timestamp +
 * IP address, stored in baa_signatures) — that record is the signed
 * agreement, and a PDF of it is available at /api/clinics/:id/baa.pdf.
 */

const TERMS_VERSION = 'v1';

const BAA_TEXT = [
  'ZENVY DIGITALS — HIPAA BUSINESS ASSOCIATE AGREEMENT & TERMS OF SERVICE (v1)',
  '',
  'This agreement is between Zenvy Digitals ("Zenvy", the software provider) and the clinic signing below ("the Clinic"). By signing, the Clinic agrees to the following terms.',
  '',
  '1. WHAT ZENVY IS. Zenvy Digitals provides billing SOFTWARE for ABA therapy clinics: claim preparation, scrubbing, submission through the Stedi clearinghouse, ERA posting, denial tracking, and reporting. Zenvy Digitals is the software provider, not the billing provider of record. The Clinic remains the billing provider of record for every claim it submits.',
  '',
  '2. THE CLINIC IS RESPONSIBLE FOR ITS CLAIMS. The Clinic is solely legally responsible for the accuracy of its medical claims, including the patient, the dates of service, the CPT codes and modifiers, the units, the diagnosis codes, the rendering and supervising providers, and the authorization numbers. Zenvy checks claims for common errors before submission (the scrubber), but a passed scrub check is not a promise that a claim is correct or that a payer will pay it. The Clinic must review every claim before it is submitted.',
  '',
  '3. NO GUARANTEE OF PAYMENT. Zenvy does not promise that any claim will be paid, or paid at any particular amount, or paid by any particular date. Payers decide payment. Denials, underpayments, and timely-filing deadlines are the Clinic\'s responsibility to follow up, using the tools Zenvy provides.',
  '',
  '4. PROTECTED HEALTH INFORMATION (PHI). The Clinic will enter PHI only inside its own clinic systems and inside the Zenvy platform, under this agreement. The Clinic will never send PHI through Fiverr chat, email, or any channel outside the platform. Zenvy stores PHI encrypted, limits access to the Clinic\'s own users, and keeps an append-only audit log of logins, patient record access, and claim submissions. Zenvy will not use or disclose PHI except as needed to provide the software, or as required by law.',
  '',
  '5. PREPAID CLAIM WALLET. The Clinic prepays its Prepaid Claim Wallet in $50 or $100 top-ups. Claims beyond the plan\'s included monthly allowance deduct the plan\'s overage rate from the wallet before submission. Consumed claim credits are non-refundable: once a claim has been submitted through Stedi, the overage deducted for it is not returned, even if the payer later denies the claim. A claim Stedi REJECTS (never submitted) is refunded in full. Unused wallet balance stays in the Clinic\'s wallet.',
  '',
  '6. SUBSCRIPTION. The Clinic pays the monthly plan price (Core $500, Growth $799, or Enterprise $1,199) or the annual prepay. The subscription may be cancelled at any time; the Clinic keeps read access to its own data after cancellation and may export it at any time.',
  '',
  '7. TEST PASSES. A 1-to-3-day test pass is evaluation access only. Live Stedi submissions stay locked during a test pass until the Clinic\'s NPI is verified, the subscription is paid, the wallet is topped up, and this agreement is signed. Sandbox and simulation submissions during a test pass are demonstrations only — no real claim is sent to a payer.',
  '',
  '8. TERMINATION FOR MISUSE. Zenvy may suspend or end access for fraud, for submitting claims the Clinic knows are false, for sharing accounts, or for any use that puts patient data at risk. Misuse is a breach of this agreement.',
  '',
  '9. LIMIT OF LIABILITY. Zenvy\'s liability for any claim under this agreement is limited to the subscription fees the Clinic paid in the three months before the event. Zenvy is not liable for payer denials, payer delays, or the Clinic\'s own billing errors.',
  '',
  '10. GOVERNING LAW. This agreement is governed by the laws of the United States. Any dispute will be handled under those laws.',
  '',
  'By signing below, the Clinic confirms it has read this agreement, understands it, and agrees to be bound by it. The signature (typed name), the date and time, and the IP address are recorded as the signed agreement.',
].join('\n');

/** The PDF lines for a signed BAA: the terms + the signature block. */
function baaPdfLines({ clinicName, signedByName, signedByTitle, signedByEmail, signature, signedAt, ipAddress }) {
  const lines = [...BAA_TEXT.split('\n')];
  lines.push('', '', 'SIGNED:');
  lines.push(`Clinic: ${clinicName || ''}`);
  lines.push(`Signed by: ${signedByName || ''}${signedByTitle ? ` (${signedByTitle})` : ''}`);
  lines.push(`Email: ${signedByEmail || ''}`);
  lines.push(`Signature: ${signature || ''}`);
  lines.push(`Signed at: ${signedAt ? new Date(signedAt).toISOString() : ''}`);
  if (ipAddress) lines.push(`IP address: ${ipAddress}`);
  lines.push(`Terms version: ${TERMS_VERSION}`);
  return lines;
}

module.exports = { TERMS_VERSION, BAA_TEXT, baaPdfLines };
