const { sendEmail } = require('./emailService');

//============================================================
//FIRESTORE INSTANCE REFERENCE (SET FROM SERVER)
//============================================================

let dbInstance = null;

function setAdminInstance(database) {
  dbInstance = database;
  console.log('✅ Firestore instance set in amcReminderService');
}

function getFirestore() {
  if (!dbInstance) {
    throw new Error('Firestore not initialized. Call setAdminInstance first.');
  }
  return dbInstance;
}

//============================================================
// DATE HELPER - India timezone safe
//============================================================/

const TIME_ZONE = 'Asia/Kolkata';

function getIndiaDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);

  const result = {};

  for (const part of parts) {
    if (part.type !== 'literal') {
      result[part.type] = Number(part.value);
    }
  }

  return result;
}

function parseDateOnly(value) {
  if (!value) return null;

  // Handle Firestore Timestamp.
  if (value && typeof value.toDate === 'function') {
    value = value.toDate();
  }

  // Handle JavaScript Date.
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return getIndiaDateParts(value);
  }

  // Handle YYYY-MM-DD without timezone shifting.
  if (typeof value === 'string') {
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);

    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);

      const check = new Date(Date.UTC(year, month - 1, day));

      if (
        check.getUTCFullYear() !== year ||
        check.getUTCMonth() !== month - 1 ||
        check.getUTCDate() !== day
      ) {
        return null;
      }

      return { year, month, day };
    }
  }

  const parsed = new Date(value);

  if (Number.isNaN(parsed.getTime())) return null;

  return getIndiaDateParts(parsed);
}

function getDaysDifference(dateValue) {
  const target = parseDateOnly(dateValue);

  if (!target) return null;

  const today = getIndiaDateParts();

  const targetUTC = Date.UTC(
    target.year,
    target.month - 1,
    target.day
  );

  const todayUTC = Date.UTC(
    today.year,
    today.month - 1,
    today.day
  );

  return Math.round((targetUTC - todayUTC) / 86400000);
}

function formatDate(dateValue) {
  const date = parseDateOnly(dateValue);

  if (!date) return '—';

  return [
    String(date.day).padStart(2, '0'),
    String(date.month).padStart(2, '0'),
    date.year
  ].join('-');
}

//============================================================
// AMC EXPIRY & PAYMENT REMINDER SERVICE
//============================================================/

// Expiry reminder intervals (preserved existing)
const REMINDER_DAYS = [30, 20, 15, 10, 5, 3, 2, 1, 0];

// Payment reminder intervals
const PAYMENT_REMINDER_DAYS = [5, 3, 1];

async function checkAMCExpiryAndSendReminders() {
  console.log('🔍 Checking AMC expiry & payment reminders...');

  try {
    const db = getFirestore();

    /========== 1. GET ALL CLIENTS FROM FIRESTORE ==========/
    const clientsSnapshot = await db.collection('clients').get();
    const clients = clientsSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    }));

    console.log(`📋 Found ${clients.length} clients`);

    /========== 2. GET EMAIL RECIPIENTS FROM SETTINGS ==========/
    const settingsDoc = await db.doc('settings/emailNotifications').get();
    let recipients = [];

    if (settingsDoc.exists) {
      const data = settingsDoc.data();
      recipients = data.amcExpiryRecipients || [];
    }

    if (recipients.length === 0) {
      console.log('⚠️ No recipients configured');
      return { success: false, message: 'No recipients configured' };
    }

    console.log(`👤 Found ${recipients.length} recipient(s)`);

    /========== 3. COLLECT DATA INDEPENDENTLY ==========/
    const expiringAMCs = [];
    const pendingPaymentAMCs = [];

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    /========== PROCESS EACH CLIENT ==========/
    clients.forEach(client => {
      // 1. Check AMC expiry ONLY when endDate exists
      if (client.amcs && client.amcs.length > 0) {
        client.amcs.forEach(amc => {
          // 1a. Check AMC expiry ONLY when endDate exists
          if (amc.endDate) {
            const daysUntilExpiry = getDaysDifference(amc.endDate);

            if (daysUntilExpiry !== null && REMINDER_DAYS.includes(daysUntilExpiry) && daysUntilExpiry >= 0) {
              expiringAMCs.push({
                clientId: client.id,
                clientName: client.name || 'Unknown Client',
                amcName: amc.amcName || 'Unnamed AMC',
                endDate: amc.endDate,
                daysUntilExpiry: daysUntilExpiry,
              });
            }
          }

          // 2. Check installments independently of endDate (NEW)
          const installments = amc.installments || [];

          installments.forEach(inst => {
            // Critical filters using actual AMC field names
            if (!inst.dueDate || inst.paymentReceived) return;

            const pendingAmount = Number(inst.pendingAmount);

            if (!Number.isFinite(pendingAmount) || pendingAmount <= 0) {
              return;
            }

            const daysUntilDue = getDaysDifference(inst.dueDate);

            if (daysUntilDue === null) return;

            // Check against payment reminder intervals [5, 3, 1]
            if (PAYMENT_REMINDER_DAYS.includes(daysUntilDue) && daysUntilDue > 0) {
              pendingPaymentAMCs.push({
                clientId: client.id,
                clientName: client.name || 'Unknown Client',
                amcName: amc.amcName || 'Unnamed AMC',
                installmentNo: inst.installmentNo || 0,
                dueDate: inst.dueDate,
                daysUntilDue,
                amount: Number(inst.amount) || 0,
                pendingAmount
              });
            }
          });
        });
      }
    });

    /========== 3. SEND EMAIL IF WE HAVE DATA ==========/
    if (expiringAMCs.length === 0 && pendingPaymentAMCs.length === 0) {
      console.log('✅ No AMCs expiring or installments due today.');
      return { success: true, message: 'No AMCs to remind about' };
    }

    console.log(`📧 Found ${expiringAMCs.length} expiring AMC(s) + ${pendingPaymentAMCs.length} pending payment AMC(s)`);

    /========== 4. SEND AMC EXPIRY & PAYMENT EMAIL ==========/
    await sendAMCExpiryEmail(recipients, expiringAMCs, pendingPaymentAMCs);

    console.log(`✅ Sent AMC reminder email`);
    return { success: true, count: expiringAMCs.length + pendingPaymentAMCs.length };

  } catch (error) {
    console.error('❌ Error checking AMC reminders:', error);
    return { success: false, message: error.message };
  }
}

//============================================================
// SEND AMC EXPIRY & PAYMENT EMAIL
//============================================================/

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[char]);
}

async function sendAMCExpiryEmail(recipients, expiringAMCs, pendingPaymentAMCs) {
  // Group expiring AMCs by days remaining
  const grouped = {};
  expiringAMCs.forEach(amc => {
    const days = amc.daysUntilExpiry;
    if (!grouped[days]) grouped[days] = [];
    grouped[days].push(amc);
  });

  const sortedDays = Object.keys(grouped).sort((a, b) => a - b);

  // Build expiry table rows
  let amcList = '';
  sortedDays.forEach(days => {
    const items = grouped[days];
    const daysNum = parseInt(days);

    items.forEach(amc => {
      const daysUntilExpiry = amc.daysUntilExpiry;

      let urgencyLabel, urgencyColor, urgencyColorBg, urgencyColorText;

      if (daysUntilExpiry === 0) {
        urgencyLabel = '🔴 EXPIRES TODAY!';
        urgencyColor = '#dc2626';
        urgencyColorBg = '#fee2e2';
        urgencyColorText = '#dc2626';
      } else if (daysUntilExpiry <= 3) {
        urgencyLabel = '🔴 URGENT';
        urgencyColor = '#dc2626';
        urgencyColorBg = '#fee2e2';
        urgencyColorText = '#dc2626';
      } else if (daysUntilExpiry <= 7) {
        urgencyLabel = '⚠️ Due Soon';
        urgencyColor = '#f59e0b';
        urgencyColorBg = '#fef3c7';
        urgencyColorText = '#92400e';
      } else {
        urgencyLabel = 'ℹ️ Upcoming';
        urgencyColor = '#3b82f6';
        urgencyColorBg = '#dbeafe';
        urgencyColorText = '#1e40af';
      }

      amcList += `
        <tr>
          <td style="padding: 8px;">${escapeHtml(amc.clientName)}</td>
          <td style="padding: 8px;">${escapeHtml(amc.amcName)}</td>
          <td style="padding: 8px;">${formatDate(amc.endDate)}</td>
          <td style="padding: 8px; text-align: center;">
            <span style="background: ${urgencyColorBg}; color: ${urgencyColorText}; padding: 2px 8px; border-radius: 10px; font-size: 11px; font-weight: 600;">
              ${daysUntilExpiry === 0 ? 'Today!' : `${daysUntilExpiry} days`}
            </span>
          </td>
        </tr>
      `;
    });
  });

  // Build payment dues rows - ONLY rows, no wrapper div
  const paymentRows = pendingPaymentAMCs.map(amc => {
    const days = amc.daysUntilExpiry;
    let daysText = '';

    if (days <= 1) {
      daysText = `${days} day${days === 1 ? '' : 's'}`;
    } else {
      daysText = `${days} days`;
    }

    return `
      <tr>
        <td style="padding: 8px;">#${amc.installmentNo}</td>
        <td style="padding: 8px;">${formatDate(amc.endDate)}</td>
        <td style="padding: 8px; color: #721c1c; font-weight: 600;">₹${amc.pendingAmount.toLocaleString('en-IN')}</td>
        <td style="padding: 8px;">${daysText}</td>
      </tr>
    `;
  }).join('');

  const totalExpiring = expiringAMCs.length;
  const totalPending = pendingPaymentAMCs.length;
  const urgentExpiring = expiringAMCs.filter(a => a.daysUntilExpiry <= 3).length;
  const urgentPending = pendingPaymentAMCs.filter(a => a.daysUntilDue <= 1).length;

  const subject = `[NetCRM] AMC Expiry & Payment Reminder - ${totalExpiring + totalPending} item(s) need attention`;

  // Build the full email - Section 1: Expiry, Section 2: Payment
  const htmlContent = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>AMC Expiry & Payment Reminder</title>
      <style>
        body {
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
          margin: 0;
          padding: 0;
          background: #f1f5f9;
          color: #0f172a;
        }
        .container {
          max-width: 680px;
          margin: 20px auto;
          background: #ffffff;
          padding: 32px;
          border-radius: 16px;
          box-shadow: 0 4px 24px rgba(0,0,0,0.06);
        }
        .header {
          border-bottom: 4px solid #3b82f6;
          padding-bottom: 20px;
          margin-bottom: 24px;
        }
        .header h1 {
          font-size: 26px;
          font-weight: 700;
          color: #0f172a;
          margin: 0;
        }
        .header .subtitle {
          color: #64748b;
          font-size: 14px;
          margin: 6px 0 0;
        }
        .summary-box {
          background: #f8fafc;
          border-radius: 12px;
          padding: 16px 20px;
          margin-bottom: 24px;
          display: flex;
          justify-content: space-between;
          align-items: center;
          flex-wrap: wrap;
          border: 1px solid #e2e8f0;
        }
        .summary-box .stat {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .summary-box .stat .number {
          font-size: 20px;
          font-weight: 700;
        }
        .summary-box .stat .label {
          color: #64748b;
          font-size: 13px;
        }
        .summary-box .stat.urgent .number {
          color: #dc2626;
        }
        .summary-box .stat.today .number {
          color: #dc2626;
        }
        .alert-box {
          background: #fef3c7;
          border-left: 4px solid #f59e0b;
          padding: 14px 18px;
          border-radius: 8px;
          margin-bottom: 24px;
          font-size: 14px;
        }
        .alert-box strong {
          color: #92400e;
        }
        .alert-box.urgent-alert {
          background: #fee2e2;
          border-left-color: #dc2626;
        }
        .alert-box.urgent-alert strong {
          color: #991b1b;
        }
        .alert-box.today-alert {
          background: #fef2f2;
          border-left-color: #dc2626;
        }
        .alert-box.today-alert strong {
          color: #dc2626;
        }
        table {
          width: 100%;
          border-collapse: collapse;
          margin: 16px 0;
          font-size: 13px;
        }
        th {
          background: #f1f5f9;
          padding: 8px 12px;
          text-align: left;
          font-weight: 600;
          color: #475569;
          text-transform: uppercase;
          font-size: 11px;
          letter-spacing: 0.05em;
          border: 1px solid #e2e8f0;
        }
        td {
          padding: 8px;
          border: 1px solid #e2e8f0;
          vertical-align: middle;
        }
        .footer {
          margin-top: 28px;
          padding-top: 20px;
          border-top: 1px solid #e2e8f0;
          text-align: center;
          font-size: 12px;
          color: #94a3b8;
        }
        .footer .brand {
          font-weight: 600;
          color: #0f172a;
        }
        .footer .meta {
          margin-top: 4px;
          font-size: 11px;
        }
        @media (max-width: 480px) {
          .container { padding: 20px; }
          .summary-box { flex-direction: column; gap: 8px; align-items: stretch; }
        }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>🔔 AMC Expiry & Payment Reminder</h1>
          <div class="subtitle">${totalExpiring + totalPending} item(s) need attention</div>
        </div>

        <!-- ===== SECTION 1: AMC EXPIRY REMINDERS ===== -->
        ${expiringAMCs.length > 0 ? `
          <div class="summary-box" style="margin-bottom: 24px;">
            <div class="stat">
              <span class="number">${expiringAMCs.length}</span>
              <span class="label">AMC Expiring</span>
            </div>
          </div>

          <table>
            <thead>
              <tr>
                <th style="padding: 8px;">Client</th>
                <th style="padding: 8px;">AMC Name</th>
                <th style="padding: 8px;">Expiry Date</th>
                <th style="padding: 8px; text-align: center;">Days</th>
              </tr>
            </thead>
            <tbody>
              ${amcList}
            </tbody>
          </table>
        ` : ''}

        <!-- ===== SECTION 2: AMC INSTALLMENT PAYMENT REMINDERS ===== -->
        ${pendingPaymentAMCs.length > 0 ? `
          <div class="summary-box" style="margin-bottom: 24px; border-left: 4px solid #dc3545;">
            <div class="stat">
              <span class="number">${totalPending}</span>
              <span class="label">Installment Payment</span>
            </div>
          </div>

          <table>
            <thead>
              <tr>
                <th style="padding: 8px;">Installment</th>
                <th style="padding: 8px;">Due Date</th>
                <th style="padding: 8px;">Pending Amount</th>
                <th style="padding: 8px; text-align: center;">Days Left</th>
              </tr>
            </thead>
            <tbody>
              ${paymentRows}
            </tbody>
          </table>
        ` : ''}

        <div class="footer">
          <div>This is an automated reminder from <span class="brand">NetCRM</span></div>
          <div class="meta">© ${new Date().getFullYear()} Netcom Systems - NetCRM</div>
          <div class="meta" style="color: #cbd5e1; font-size: 10px;">This is an automated message, please do not reply.</div>
        </div>
      </div>
    </body>
    </html>
  `;

  const toEmail = recipients.join(',');
  await sendEmail(toEmail, subject, htmlContent);
}

//============================================================
// EXPORT
//============================================================/

module.exports = {
  checkAMCExpiryAndSendReminders,
  setAdminInstance
};