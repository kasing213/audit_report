import { Document } from 'mongodb';
import { OrgId, DEFAULT_ORG, orgMatch } from '../outreach/orgs';

/**
 * Helper function to calculate month date range
 * @param month Format: "YYYY-MM" or "current"
 * @returns Object with startDate and endDate in YYYY-MM-DD format
 */
export function getMonthDateRange(month: string): { startDate: string; endDate: string } {
  let year: number;
  let monthNum: number;

  if (month === 'current') {
    const now = new Date();
    year = now.getFullYear();
    monthNum = now.getMonth() + 1;
  } else {
    const [yearStr, monthStr] = month.split('-');
    year = parseInt(yearStr, 10);
    monthNum = parseInt(monthStr, 10);
  }

  const startDate = `${year}-${String(monthNum).padStart(2, '0')}-01`;

  // Calculate last day of month
  const lastDay = new Date(year, monthNum, 0).getDate();
  const endDate = `${year}-${String(monthNum).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

  return { startDate, endDate };
}

/**
 * Build aggregation pipeline for cases by follower and month
 * Groups events by phone number to create customer case views
 * @param follower Staff member name
 * @param month Format: "YYYY-MM" or "current"
 * @returns MongoDB aggregation pipeline
 */
export function buildCasesByFollowerAndMonthPipeline(follower: string, month: string): Document[] {
  const { startDate, endDate } = getMonthDateRange(month);

  return [
    // Stage 1: Filter by follower + month. Reports are Company-only.
    {
      $match: {
        follower: follower,
        date: { $gte: startDate, $lte: endDate },
        deleted: { $ne: true },
        org_id: orgMatch(DEFAULT_ORG)
      }
    },

    // Stage 2: Sort by phone, then date/time (for $first/$last aggregation)
    {
      $sort: {
        'customer.phone': 1,
        date: 1,
        created_at: 1
      }
    },

    // Stage 3: Group by phone to create cases
    {
      $group: {
        _id: '$customer.phone',
        first_contact_date: { $first: '$date' },
        last_update_date: { $last: '$date' },
        current_name: { $last: '$customer.name' },
        current_page: { $last: '$page' },
        current_destination: { $last: '$destination' },
        current_follower: { $last: '$follower' },
        current_reason_code: { $last: '$reason_code' },
        current_status_text: { $last: '$status_text' },
        current_temperature: { $last: '$temperature' },
        history: {
          $push: {
            date: '$date',
            status: { $ifNull: ['$reason_code', '$status_text'] },
            reason_code: '$reason_code',
            note: '$note',
            created_at: '$created_at'
          }
        },
        total_events: { $sum: 1 }
      }
    },

    // Stage 4: Reshape output to match CustomerCase interface
    {
      $project: {
        _id: 0,
        phone: '$_id',
        name: '$current_name',
        page: '$current_page',
        destination: '$current_destination',
        follower: '$current_follower',
        first_contact_date: 1,
        last_update_date: 1,
        current_status: { $ifNull: ['$current_reason_code', '$current_status_text'] },
        current_reason_code: 1,
        current_temperature: 1,
        history: 1,
        total_events: 1
      }
    },

    // Stage 5: Sort by last update (most recent first)
    {
      $sort: { last_update_date: -1 }
    }
  ];
}

/**
 * Build aggregation pipeline for all unique customers (optionally filtered by follower).
 * Groups all events by phone number regardless of month.
 */
export function buildAllCustomersPipeline(follower?: string, orgId: OrgId = DEFAULT_ORG): Document[] {
  const matchStage: any = {
    'customer.phone': { $ne: null },
    deleted: { $ne: true },
    org_id: orgMatch(orgId)
  };
  if (follower) {
    matchStage.follower = follower;
  }

  return [
    { $match: matchStage },
    { $sort: { 'customer.phone': 1, date: 1, created_at: 1 } },
    {
      $group: {
        _id: '$customer.phone',
        first_contact_date: { $first: '$date' },
        last_update_date: { $last: '$date' },
        current_name: { $last: '$customer.name' },
        current_page: { $last: '$page' },
        current_destination: { $last: '$destination' },
        current_follower: { $last: '$follower' },
        current_reason_code: { $last: '$reason_code' },
        current_status_text: { $last: '$status_text' },
        current_temperature: { $last: '$temperature' },
        latest_note: { $last: '$note' },
        history: {
          $push: {
            date: '$date',
            status: { $ifNull: ['$reason_code', '$status_text'] },
            reason_code: '$reason_code',
            note: '$note',
            created_at: '$created_at'
          }
        },
        total_events: { $sum: 1 }
      }
    },
    {
      $project: {
        _id: 0,
        phone: '$_id',
        name: '$current_name',
        page: '$current_page',
        destination: '$current_destination',
        follower: '$current_follower',
        first_contact_date: 1,
        last_update_date: 1,
        current_status: { $ifNull: ['$current_reason_code', '$current_status_text'] },
        current_reason_code: 1,
        current_temperature: 1,
        latest_note: 1,
        history: 1,
        total_events: 1
      }
    },
    { $sort: { last_update_date: -1 } }
  ];
}

/**
 * Build a paginated pipeline for QuickBook-imported customers only — those with at least
 * one event from a spreadsheet import (source.model === 'csv-import'). Returns a single
 * $facet document: { data: CustomerCase[] (page slice), meta: [{ total }] }.
 */
export function buildQuickBookCustomersPipeline(page: number, pageSize: number, orgId: OrgId = DEFAULT_ORG): Document[] {
  const skip = (Math.max(1, page) - 1) * pageSize;

  return [
    { $match: { 'customer.phone': { $ne: null }, deleted: { $ne: true }, org_id: orgMatch(orgId) } },
    { $sort: { 'customer.phone': 1, date: 1, created_at: 1 } },
    {
      $group: {
        _id: '$customer.phone',
        first_contact_date: { $first: '$date' },
        last_update_date: { $last: '$date' },
        current_name: { $last: '$customer.name' },
        current_page: { $last: '$page' },
        current_destination: { $last: '$destination' },
        current_follower: { $last: '$follower' },
        current_reason_code: { $last: '$reason_code' },
        current_status_text: { $last: '$status_text' },
        current_temperature: { $last: '$temperature' },
        latest_note: { $last: '$note' },
        history: {
          $push: {
            date: '$date',
            status: { $ifNull: ['$reason_code', '$status_text'] },
            reason_code: '$reason_code',
            note: '$note',
            created_at: '$created_at'
          }
        },
        total_events: { $sum: 1 },
        import_models: { $addToSet: '$source.model' }
      }
    },
    // Keep only customers with at least one spreadsheet-import event (the QuickBook lists).
    { $match: { import_models: 'csv-import' } },
    {
      $project: {
        _id: 0,
        phone: '$_id',
        name: '$current_name',
        page: '$current_page',
        destination: '$current_destination',
        follower: '$current_follower',
        first_contact_date: 1,
        last_update_date: 1,
        current_status: { $ifNull: ['$current_reason_code', '$current_status_text'] },
        current_reason_code: 1,
        current_temperature: 1,
        latest_note: 1,
        history: 1,
        total_events: 1
      }
    },
    { $sort: { last_update_date: -1 } },
    {
      $facet: {
        data: [{ $skip: skip }, { $limit: pageSize }],
        meta: [{ $count: 'total' }]
      }
    }
  ];
}

/**
 * Build aggregation pipeline for stale customers — those not contacted in X days.
 *
 * `quickBookOnly` (2026-08-01 outreach-failure-taxonomy spec) restricts the
 * result to phones with at least one spreadsheet-import event (source.model ===
 * 'csv-import'), the same filter buildQuickBookCustomersPipeline uses, so
 * Telegram-decoded and worker-written leads can never be targeted by outreach.
 * It defaults to false: this pipeline also backs the /crm bot command and the
 * CRM dashboard's stale view, which must keep reporting on every customer.
 * Only outreach candidate selection passes true.
 */
export function buildStaleCustomersPipeline(
  daysThreshold: number,
  follower?: string,
  orgId: OrgId = DEFAULT_ORG,
  // true = QuickBook only (csv-import), as before; a list = keep phones with an
  // event from any of these source models (outreach: QuickBook + sales entries).
  quickBookOnly: boolean | string[] = false
): Document[] {
  const sourceModels = quickBookOnly === true ? ['csv-import'] : Array.isArray(quickBookOnly) ? quickBookOnly : null;
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysThreshold);
  const cutoffStr = cutoffDate.toISOString().slice(0, 10);

  const matchStage: any = {
    'customer.phone': { $ne: null },
    deleted: { $ne: true },
    org_id: orgMatch(orgId)
  };
  if (follower) {
    matchStage.follower = follower;
  }

  return [
    { $match: matchStage },
    { $sort: { 'customer.phone': 1, date: 1, created_at: 1 } },
    {
      $group: {
        _id: '$customer.phone',
        first_contact_date: { $first: '$date' },
        last_update_date: { $last: '$date' },
        current_name: { $last: '$customer.name' },
        current_page: { $last: '$page' },
        current_destination: { $last: '$destination' },
        current_follower: { $last: '$follower' },
        current_reason_code: { $last: '$reason_code' },
        current_status_text: { $last: '$status_text' },
        current_temperature: { $last: '$temperature' },
        latest_note: { $last: '$note' },
        history: {
          $push: {
            date: '$date',
            status: { $ifNull: ['$reason_code', '$status_text'] },
            reason_code: '$reason_code',
            note: '$note',
            created_at: '$created_at'
          }
        },
        total_events: { $sum: 1 },
        import_models: { $addToSet: '$source.model' },
        // A close-sell that booked (booked field, or "កក់=N" in older notes).
        booked_any: {
          $max: {
            $or: [
              { $gt: [{ $ifNull: ['$booked', 0] }, 0] },
              { $regexMatch: { input: { $ifNull: ['$note', ''] }, regex: '(^|; )កក់=[1-9]' } }
            ]
          }
        }
      }
    },
    {
      $match: {
        last_update_date: { $lte: cutoffStr }
      }
    },
    // Outreach only: keep customers with at least one event from the chosen
    // sources (QuickBook imports, plus sales entries when that list is on).
    // Opt-in because this pipeline also backs the /crm bot command and the CRM
    // dashboard's stale view, and those must keep showing every customer.
    ...(sourceModels ? [{ $match: { import_models: { $in: sourceModels } } }] : []),
    {
      $project: {
        _id: 0,
        phone: '$_id',
        name: '$current_name',
        page: '$current_page',
        destination: '$current_destination',
        follower: '$current_follower',
        first_contact_date: 1,
        last_update_date: 1,
        current_status: { $ifNull: ['$current_reason_code', '$current_status_text'] },
        current_reason_code: 1,
        current_temperature: 1,
        latest_note: 1,
        history: 1,
        total_events: 1,
        import_models: 1,
        booked_any: 1
      }
    },
    { $sort: { last_update_date: 1 } }
  ];
}

/**
 * Build aggregation pipeline for customers filtered by most recent reason code.
 */
export function buildCustomersByReasonPipeline(reasonCode: string, follower?: string, orgId: OrgId = DEFAULT_ORG): Document[] {
  const matchStage: any = {
    'customer.phone': { $ne: null },
    deleted: { $ne: true },
    org_id: orgMatch(orgId)
  };
  if (follower) {
    matchStage.follower = follower;
  }

  return [
    { $match: matchStage },
    { $sort: { 'customer.phone': 1, date: 1, created_at: 1 } },
    {
      $group: {
        _id: '$customer.phone',
        first_contact_date: { $first: '$date' },
        last_update_date: { $last: '$date' },
        current_name: { $last: '$customer.name' },
        current_page: { $last: '$page' },
        current_destination: { $last: '$destination' },
        current_follower: { $last: '$follower' },
        current_reason_code: { $last: '$reason_code' },
        current_status_text: { $last: '$status_text' },
        current_temperature: { $last: '$temperature' },
        latest_note: { $last: '$note' },
        history: {
          $push: {
            date: '$date',
            status: { $ifNull: ['$reason_code', '$status_text'] },
            reason_code: '$reason_code',
            note: '$note',
            created_at: '$created_at'
          }
        },
        total_events: { $sum: 1 }
      }
    },
    {
      $match: {
        current_reason_code: reasonCode
      }
    },
    {
      $project: {
        _id: 0,
        phone: '$_id',
        name: '$current_name',
        page: '$current_page',
        destination: '$current_destination',
        follower: '$current_follower',
        first_contact_date: 1,
        last_update_date: 1,
        current_status: { $ifNull: ['$current_reason_code', '$current_status_text'] },
        current_reason_code: 1,
        current_temperature: 1,
        latest_note: 1,
        history: 1,
        total_events: 1
      }
    },
    { $sort: { last_update_date: -1 } }
  ];
}

/**
 * Build aggregation pipeline for customers with a given temperature within a month range.
 * Used by /hot, /warm, /cold Telegram commands.
 */
export function buildCustomersByTemperatureAndMonthPipeline(
  temperature: 'hot' | 'warm' | 'cold',
  month: string,
  follower?: string
): Document[] {
  const { startDate, endDate } = getMonthDateRange(month);

  // Temperature reports (/hot /warm /cold) are Company-only.
  const matchStage: any = {
    'customer.phone': { $ne: null },
    date: { $gte: startDate, $lte: endDate },
    deleted: { $ne: true },
    org_id: orgMatch(DEFAULT_ORG)
  };
  if (follower) {
    matchStage.follower = follower;
  }

  return [
    { $match: matchStage },
    { $sort: { 'customer.phone': 1, date: 1, created_at: 1 } },
    {
      $group: {
        _id: '$customer.phone',
        first_contact_date: { $first: '$date' },
        last_update_date: { $last: '$date' },
        current_name: { $last: '$customer.name' },
        current_page: { $last: '$page' },
        current_destination: { $last: '$destination' },
        current_follower: { $last: '$follower' },
        current_reason_code: { $last: '$reason_code' },
        current_status_text: { $last: '$status_text' },
        current_temperature: { $last: '$temperature' },
        latest_note: { $last: '$note' },
        history: {
          $push: {
            date: '$date',
            status: { $ifNull: ['$reason_code', '$status_text'] },
            reason_code: '$reason_code',
            note: '$note',
            created_at: '$created_at'
          }
        },
        total_events: { $sum: 1 }
      }
    },
    {
      $match: {
        current_temperature: temperature
      }
    },
    {
      $project: {
        _id: 0,
        phone: '$_id',
        name: '$current_name',
        page: '$current_page',
        destination: '$current_destination',
        follower: '$current_follower',
        first_contact_date: 1,
        last_update_date: 1,
        current_status: { $ifNull: ['$current_reason_code', '$current_status_text'] },
        current_reason_code: 1,
        current_temperature: 1,
        latest_note: 1,
        history: 1,
        total_events: 1
      }
    },
    { $sort: { last_update_date: -1 } }
  ];
}

/**
 * Build aggregation pipeline for monthly cases summary (all followers)
 * Used for Excel export "Cases Summary" sheet
 * @param year Year number (e.g., 2025)
 * @param month Month number (1-12)
 * @param groupId Optional group ID to filter by specific group
 * @returns MongoDB aggregation pipeline
 */
export function buildMonthlyCasesSummaryPipeline(year: number, month: number, groupId?: string, follower?: string): Document[] {
  const monthStr = `${year}-${String(month).padStart(2, '0')}`;
  const { startDate, endDate } = getMonthDateRange(monthStr);

  // Monthly cases summary (Excel export / reports) is Company-only.
  const matchStage: any = {
    date: { $gte: startDate, $lte: endDate },
    deleted: { $ne: true },
    org_id: orgMatch(DEFAULT_ORG)
  };

  // Add group filter if specified
  if (groupId) {
    matchStage.group_id = groupId;
  }

  // Add follower filter if specified
  if (follower) {
    matchStage.follower = follower;
  }

  return [
    // Stage 1: Filter by month and optionally by group
    {
      $match: matchStage
    },

    // Stage 2: Sort by phone, then date/time
    {
      $sort: {
        'customer.phone': 1,
        date: 1,
        created_at: 1
      }
    },

    // Stage 3: Group by phone to create cases
    {
      $group: {
        _id: '$customer.phone',
        first_contact_date: { $first: '$date' },
        last_update_date: { $last: '$date' },
        current_name: { $last: '$customer.name' },
        current_page: { $last: '$page' },
        current_destination: { $last: '$destination' },
        current_follower: { $last: '$follower' },
        current_reason_code: { $last: '$reason_code' },
        current_status_text: { $last: '$status_text' },
        current_temperature: { $last: '$temperature' },
        history: {
          $push: {
            date: '$date',
            status: { $ifNull: ['$reason_code', '$status_text'] },
            reason_code: '$reason_code',
            note: '$note',
            created_at: '$created_at'
          }
        },
        total_events: { $sum: 1 }
      }
    },

    // Stage 4: Reshape output
    {
      $project: {
        _id: 0,
        phone: '$_id',
        name: '$current_name',
        page: '$current_page',
        destination: '$current_destination',
        follower: '$current_follower',
        first_contact_date: 1,
        last_update_date: 1,
        current_status: { $ifNull: ['$current_reason_code', '$current_status_text'] },
        current_reason_code: 1,
        current_temperature: 1,
        history: 1,
        total_events: 1
      }
    },

    // Stage 5: Sort by last update (most recent first)
    {
      $sort: { last_update_date: -1 }
    }
  ];
}
