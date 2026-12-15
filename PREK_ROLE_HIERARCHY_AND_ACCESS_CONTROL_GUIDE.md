# Pre-K Division Incident Portal: Role Hierarchy, Access Controls & Account Creation Guide

> **Reference Document:** `Pre-K_Incident_Portal_BRD_v1.1.pdf`  
> **Backend Architecture:** Pure BRD v1.1 5-Tier RBAC & Incident Safety Management

---

## 1. Executive Overview & Purpose

The **Pre-K Division National Incident & Safety Reporting Portal** covers approximately **2,000 pre-K centres** across **23 Indian States** organized into **5 operational zones** (*North, South, East, West, Central*).

To maintain child safety, strict accountability, data privacy, and timely escalation, the portal implements:
1. **5-Tier Strict Hierarchy:** Clear boundaries from frontline pre-K centres up to national leadership.
2. **Horizontal Peer Isolation:** Same-level peers (AOM vs AOM, BM vs BM) can **never** see or modify each other's incident reports.
3. **1-AOM-per-Centre Rule:** A single pre-K centre can **never** be assigned to multiple AOMs.
4. **Role-Enforced Case Closure Matrix:** Frontline managers cannot close severe safety cases. POCSO and Corporal Punishment are **mandatorily Critical** and can **only** be resolved by Central Admin.
5. **Feedback Team role:** Centre-level staff who can view and report incidents for their assigned centres (see [Section 3](#3-the-6-roles-scope-permissions--responsibilities)).
6. **Per-User Permissions:** Central Admin can grant any individual user (any role) extra permissions on top of their role (see [Section 13](#13-per-user-permission-system-central-admin-grants)).

---

## 2. Visual Operational Hierarchy

```
                            ┌──────────────────────────────────────────────┐
                            │      CENTRAL (Software Super Admin)          │
                            │              (~2 users)                      │
                            │   • 100% Full software control               │
                            │   • User provisioning & admin management     │
                            │   • Closes Critical cases (POCSO, CP)        │
                            └──────────────────────┬───────────────────────┘
                                                   │
                            ┌──────────────────────┴───────────────────────┐
                            │            NATIONAL HEAD                     │
                            │              (~3 users)                      │
                            │   • Strategic oversight (All 23 States)      │
                            │   • National & Zone Dashboards               │
                            │   • Can reassign any case                    │
                            └──────────────────────┬───────────────────────┘
                                                   │
                    ┌──────────────────────────────┴──────────────────────────────┐
                    │                                                             │
        ┌───────────┴───────────┐                                     ┌───────────┴───────────┐
        │   RSO (West Zone)     │    ... (4 Zone Officers:            │   RSO (North Zone)    │
        │      (~4 users)       │         West, North, South, East)   │      (~4 users)       │
        │ • Owns High Cases     │                                     │ • Owns High Cases     │
        │ • Zone Dashboard      │                                     │ • Zone Dashboard      │
        └───────────┬───────────┘                                     └───────────┬───────────┘
                    │                                                             │
        ┌───────────┴───────────┐                                     ┌───────────┴───────────┐
        │   BM (Mumbai Cluster) │    ... (~25 Business Managers:      │   BM (Delhi Cluster)  │
        │ • Owns Medium Cases   │         each supervises a cluster)  │ • Owns Medium Cases   │
        └───────────┬───────────┘                                     └───────────┬───────────┘
                    │                                                             │
      ┌─────────────┴─────────────┐                                 ┌─────────────┴─────────────┐
      │                           │                                 │                           │
┌─────┴───────────────┐     ┌─────┴───────────────┐           ┌─────┴───────────────┐     ┌─────┴───────────────┐
│  AOM 1 (Bandra)     │     │  AOM 2 (Andheri)    │           │  AOM 3 (Delhi-1)    │     │  AOM 4 (Delhi-2)    │
│ Centres: [Bandra]   │     │ Centres: [Andheri]  │           │ Centres: [Rohini]   │     │ Centres: [Saket]    │
│ • Owns Low Cases    │     │ • Owns Low Cases    │           │ • Owns Low Cases    │     │ • Owns Low Cases    │
│ ❌ CANNOT SEE AOM 2 │     │ ❌ CANNOT SEE AOM 1 │           │ ❌ CANNOT SEE AOM 4 │     │ ❌ CANNOT SEE AOM 3 │
└─────────────────────┘     └─────────────────────┘           └─────────────────────┘     └─────────────────────┘
```

---

## 3. The 6 Roles: Scope, Permissions & Responsibilities

| Tier | Role Name (`role`) | Approx Users | Assigned Scope | Key Responsibilities & Permissions | Case Closure Authority |
|:---:|---|:---:|---|---|---|
| **1** | **Area Operations Manager (`AOM`)** | ~60 | Local pre-K centres (~30–35 centres each) | First respondent. Reports incidents; investigates locally; resolves & closes **Low-severity** cases. | **Low** only |
| **2** | **Business Manager (`BM`)** | ~25 | Cluster of areas within a zone (~70–100 centres) | Supervises 2–3 AOMs. Owns & resolves **Medium-severity** cases; reviews weekly Low incident logs. | **Low, Medium** |
| **3** | **Regional Safety Officer (`RSO`)** | ~4 | Full Zone (e.g. West, North) (~500 centres) | Leads child-safety investigations; owns **High-severity** cases; accesses Zone Overview Dashboard (`/api/incident-stats`). | **Low, Medium, High** |
| **4** | **National Head (`National Head`)** | ~3 | National (All 5 zones, 23 states) | Executive oversight. Accesses National Dashboard (`/api/national-dashboard`); monitors rate bands & States to Watch; can reassign cases. | **All Severities** |
| **5** | **Central Admin (`Central`)** | ~2 | National (Full Software Control) | Software Super Admin. User administration (`POST /api/users`, `PUT /api/users/:id`); unlocks accounts; audit trail access; owns and resolves **Critical** cases (POCSO & Corporal Punishment). Grants per-user permissions. | **All Severities (Sole closer of Critical)** |
| — | **Feedback Team (`Feedback Team`)** | Any number per centre | Own assigned centre(s) only (same data scope as AOM) | Views incidents and dashboards for their centres; **reports** incidents for their centres. Cannot edit, change status of, or close incidents unless Central grants `incidents.update` / `incidents.close_any`. Cannot list users. | **None** (unless granted `incidents.close_any`) |

> **Role string for API calls:** send `"role": "Feedback Team"`. The backend also accepts `feedback team`, `feedback_team`, `feedbackteam` and `feedback` and stores them as `"Feedback Team"`.
>
> **Who sees Feedback Team users in `GET /api/users`:** Central, National Head, RSO (own zone) and BM (own cluster).
>
> **Any role can receive extra permissions from Central.** The table above is the default behaviour; see [Section 13](#13-per-user-permission-system-central-admin-grants).

---

## 4. Same-Level Peer Isolation & Centre Allocation Rules

### 4.1 Strict Horizontal Peer Isolation
- **AOM 1 cannot see AOM 2's cases:** Even though both are in Mumbai, AOM Bandra cannot access reports belonging to AOM Andheri.
- **BM 1 cannot see BM 2's cases:** BM Mumbai cannot view cases in Pune Cluster.
- **RSO West cannot see RSO North's cases.**
- **Visibility is strictly upward:** A supervisor can see everything below them, but never across to another supervisor at the same rank.

### 4.2 1-AOM-per-Centre Mutual Exclusivity Rule
To guarantee horizontal peer isolation:
- **A single centre can have only ONE active AOM.**
- This rule does **not** apply to Feedback Team: a centre can have any number of Feedback Team members, and a Feedback Team member can share a centre with its AOM.
- If Central Admin tries to assign `Bandra Centre` to AOM 2 when it is already assigned to AOM 1, the backend rejects it with **HTTP 400 Bad Request**:
  ```json
  {
    "success": false,
    "message": "Centre allocation conflict: A single centre cannot have multiple AOMs. Conflicting assignments: AOM Bandra (@aom_bandra) already manages: Bandra Centre",
    "conflicts": [
      "AOM Bandra (@aom_bandra) already manages: Bandra Centre"
    ]
  }
  ```

---

## 5. Escalation Matrix, SLAs & Case Closure Rules

### 5.1 Escalation Matrix & SLAs

| Severity | Default Incident Types | Escalation Owner | SLA Window | Operational Action Required | Authorized Closure Roles |
|---|---|---|---|---|---|
| **Low** | Behavioural Issue, Near Miss, Theft | `AOM` | **3 working days** (72 hrs) | Log case, investigate locally, resolve and close. Include in weekly summary to BM. | `AOM`, `BM`, `RSO`, `National Head`, `Central` |
| **Medium** | Accident, Health Problem, Misconduct, Other | `BM` | **48 hours** | Review with AOM, agree corrective action, keep RSO informed via weekly rollup. | `BM`, `RSO`, `National Head`, `Central` |
| **High** | Unsubstantiated Claims | `RSO` | **24 hours** | Lead investigation directly, initiate parent communication, notify National Head & Central. | `RSO`, `National Head`, `Central` |
| **Critical** | **POCSO, Corporal Punishment** | `Central` | **2 hours (immediate)** | Mandatory / statutory reporting triggered. Simultaneous notification to RSO, National Head & Central. | **`Central` only** |

> **Permission override:** a user granted `incidents.close_any` by Central can close incidents of **any** severity regardless of role. Feedback Team is not in any closure list by default.

### 5.2 Mandatory Critical (Non-Downgradable Rule)
- **POCSO** and **Corporal Punishment** are classified as **Critical** by law and system policy.
- **No user (not even Central Admin)** can downgrade POCSO or Corporal Punishment to High, Medium, or Low.
- Frontline AOMs and BMs **cannot close** Critical cases. If an AOM attempts `PUT /api/update-incident-status/:id` with `status: "Closed"` on a Critical case, the backend returns:
  ```json
  {
    "success": false,
    "message": "Role 'AOM' is not authorized to close 'Critical' incidents. Closure is restricted to: Central, superAdmin"
  }
  ```

---

## 6. How Central Admin Creates Accounts (`POST /api/users`)

Only **Central Admin (`Central`)** can provision accounts, or a user Central has granted `users.create`. Users with a delegated `users.create` **cannot** create `Central` accounts (HTTP 403).

**Optional `permissions` field (Central only):** any create payload may include `"permissions": ["users.view", ...]` to grant permissions at creation. Non-Central requesters sending this field get HTTP 403.

### 6.1 Creating an Area Operations Manager (AOM)
An AOM requires a list of **unique centres** they manage:
```http
POST /api/users
Authorization: Bearer <central_admin_token>
Content-Type: application/json

{
  "name": "AOM Rajesh Kumar",
  "username": "aom_rajesh",
  "password": "Password@123",
  "email": "rajesh@lighthouse.com",
  "phone": "9876543210",
  "role": "AOM",
  "zone": "West",
  "cluster": "Mumbai Cluster",
  "centres": ["Bandra Centre", "Juhu Centre"]
}
```

### 6.2 Creating a Business Manager (BM)
A BM supervises a cluster of areas:
```http
POST /api/users
Authorization: Bearer <central_admin_token>
Content-Type: application/json

{
  "name": "BM Siddharth Deshmukh",
  "username": "bm_siddharth",
  "password": "Password@123",
  "email": "siddharth@lighthouse.com",
  "phone": "9876543211",
  "role": "BM",
  "zone": "West",
  "cluster": "Mumbai Cluster",
  "centres": []
}
```

### 6.3 Creating a Regional Safety Officer (RSO)
An RSO manages an entire Zone:
```http
POST /api/users
Authorization: Bearer <central_admin_token>
Content-Type: application/json

{
  "name": "Dipu",
  "username": "dipu",
  "password": "Password@123",
  "phone": "6789054321",
  "role": "RSO",
  "zone": "North-Nagpur",
  "centres": []
}
```
*(Note: If `email` is omitted, the backend now automatically defaults to `<username>@lighthouse.com` so creation succeeds seamlessly!)*

### 6.4 Creating a National Head
```http
POST /api/users
Authorization: Bearer <central_admin_token>
Content-Type: application/json

{
  "name": "Dr. Anita Sharma",
  "username": "national_head_anita",
  "password": "Password@123",
  "email": "anita@lighthouse.com",
  "role": "National Head",
  "zone": "",
  "centres": []
}
```

### 6.5 Creating a Feedback Team Member
A Feedback Team member requires a `zone` and at least one centre. Several Feedback Team members can be assigned the same centre:
```http
POST /api/users
Authorization: Bearer <central_admin_token>
Content-Type: application/json

{
  "name": "Neha Joshi",
  "username": "ft_neha",
  "password": "Password@123",
  "email": "neha@lighthouse.com",
  "phone": "9876543212",
  "role": "Feedback Team",
  "zone": "West",
  "cluster": "Mumbai Cluster",
  "centres": ["Bandra Centre"],
  "permissions": ["incidents.update"]
}
```
`cluster` and `permissions` are optional. Validation errors:
- Missing zone: `"Zone is required for Feedback Team role (e.g. West, North, South, East, Central)."`
- Missing centres: `"Centres are required for Feedback Team role (must assign at least 1 pre-K centre)."`

### 6.6 Bulk Importing Feedback Team Members (`POST /api/users/bulk-import-feedback-team`)
Works the same way as the RSO / BM bulk imports. Allowed for Central, or any user granted `users.bulk_import`.

Send **either** a spreadsheet **or** JSON:

**Option A: Excel / CSV upload** (`multipart/form-data`, field name `file`, `.xlsx` / `.xls` / `.csv`, max 5 MB). The first sheet is read and the first row must be headers:

| Zone | Centres | Cluster | Name | Email | Username | Password | Mobile No | Permissions |
|---|---|---|---|---|---|---|---|---|
| West | Bandra Centre, Juhu Centre | Mumbai Cluster | Neha Joshi | neha@lighthouse.com | ft_neha | Password@123 | 9876543212 | incidents.update |
| West | Bandra Centre | | Amit Rao | amit@lighthouse.com | ft_amit | Password@123 | 9876543213 | |

```http
POST /api/users/bulk-import-feedback-team
Authorization: Bearer <central_admin_token>
Content-Type: multipart/form-data

file=<feedback_team.xlsx>
```

**Option B: JSON body** (array in `rows`, `feedbackTeamList` or `data`, or a raw array):
```json
{
  "rows": [
    {
      "Zone": "West",
      "Centres": "Bandra Centre, Juhu Centre",
      "Cluster": "Mumbai Cluster",
      "Name": "Neha Joshi",
      "Email": "neha@lighthouse.com",
      "Username": "ft_neha",
      "Password": "Password@123",
      "Mobile No": "9876543212",
      "Permissions": "incidents.update"
    }
  ]
}
```

**Columns** (headers are case-insensitive):

| Column | Required | Accepted header names | Notes |
|---|:---:|---|---|
| Zone | ✅ | `Zone`, `Zone Name` | |
| Centres | ✅ | `Centres`, `Centre`, `Centers`, `Center`, `Centre Name(s)`, `School(s)` | Comma or semicolon separated. The same centre can appear in many rows (no 1-per-centre limit). |
| Cluster | ❌ | `Cluster`, `Cluster Name` | |
| Name | ✅ | `Name`, `Feedback Team Member`, `Feedback Team`, `Feedback Member`, `Member Name` | |
| Email | ✅ | `Email`, `Email ID`, `Email Address` | |
| Username | ✅ | `Username`, `User Name` | |
| Password | ✅ | `Password`, `Pass` | |
| Mobile No | ✅ | `Mobile No`, `Mobile`, `Phone`, `Contact No` | |
| Permissions | ❌ | `Permissions`, `Permission` | Comma-separated keys from [Section 13.1](#131-permission-catalog). **Central only**: if a non-Central importer fills this column, that row fails. |

**Response** (HTTP `201` if at least one row was created, `400` if every row failed). Each row succeeds or fails on its own:
```json
{
  "success": true,
  "message": "Bulk Feedback Team import completed: 1 created, 1 failed.",
  "summary": { "totalRows": 2, "createdCount": 1, "failedCount": 1 },
  "created": [
    {
      "row": 2,
      "id": "6660ab...",
      "name": "Neha Joshi",
      "username": "ft_neha",
      "email": "neha@lighthouse.com",
      "phone": "9876543212",
      "role": "Feedback Team",
      "zone": "West",
      "zones": ["West"],
      "cluster": "Mumbai Cluster",
      "clusters": ["Mumbai Cluster"],
      "centres": ["Bandra Centre", "Juhu Centre"],
      "permissions": ["incidents.update"],
      "isActive": true
    }
  ],
  "failed": [
    {
      "row": 3,
      "username": "ft_amit",
      "email": "amit@lighthouse.com",
      "centres": "Bandra Centre",
      "reason": "Username '@ft_amit' is already taken."
    }
  ]
}
```
`row` is the spreadsheet row number (header = row 1) for file uploads, or the 1-based array position for JSON.

**Row failure reasons** (show these to the user per row):
- `Missing required field(s): Zone, Centres, ...`
- `Username '@x' is already taken.` / `Email 'x' is already registered.` (also caught for duplicates within the same file)
- `Username or email belongs to a soft-deleted account (restore it instead).`
- `Invalid permission(s): ...`
- `Only Central administrators can grant permissions (remove the Permissions column).`

The whole import is recorded in the audit log as `USER_BULK_IMPORT_FEEDBACK_TEAM`.

---

## 7. Explaining the Curl Request & Exact Field Validation

### The Original Curl Request:
```bash
curl --url 'http://63.142.251.57:9000/api/users' \
  -H 'Authorization: Bearer <central_admin_token>' \
  -H 'Content-Type: application/json' \
  --data-raw '{"name":"Dipu","username":"dipu","password":"123456","phone":"6789054321","role":"RSO","zone":"North-Nagpur","centres":[],"mobileNo":"6789054321","schoolId":"6afbeb2e7ea953a15914da16","branchGroupName":"North-Nagpur","regionHeadName":"Dipu","AssignedBranch":[]}'
```

### Why It Failed:
1. **Missing `email` field:** The payload contained `name, username, password, phone, role, zone`, but had **no `email`**.
2. **Old Prototype Legacy Fields:** The payload included legacy parameters (`schoolId`, `branchGroupName`, `regionHeadName`, `AssignedBranch`) from the obsolete school-management prototype rather than the new scalable Pre-K BRD v1.1 model.

---

### Modern Pure BRD v1.1 Validation Logic

The backend now uses strict, scalable, and descriptive validation that tells the client **exactly which fields are missing**:

```json
{
  "success": false,
  "message": "Missing required field: email.",
  "missingFields": ["email"]
}
```

If multiple fields are missing (e.g. both `email` and `phone`):
```json
{
  "success": false,
  "message": "Missing required fields: email, phone.",
  "missingFields": ["email", "phone"]
}
```

---

### Clean Payload for RSO Creation:

```json
{
  "name": "Dipu",
  "username": "dipu",
  "email": "dipu@lighthouse.com",
  "phone": "6789054321",
  "password": "Password@123",
  "role": "RSO",
  "zone": "North"
}
```

### Clean Payload for BM Creation:

```json
{
  "name": "BM Siddharth",
  "username": "bm_siddharth",
  "email": "siddharth@lighthouse.com",
  "phone": "9876543210",
  "password": "Password@123",
  "role": "BM",
  "zone": "West",
  "cluster": "Mumbai Cluster"
}
```

### Clean Payload for AOM Creation:

```json
{
  "name": "AOM Karan",
  "username": "aom_karan",
  "email": "karan@lighthouse.com",
  "phone": "9876543211",
  "password": "Password@123",
  "role": "AOM",
  "zone": "West",
  "cluster": "Mumbai Cluster",
  "centres": ["Bandra Centre", "Juhu Centre"]
}
```

---

## 8. Summary Checklist for Frontend Integrators

- **Logging in (`POST /auth/login`):** Returns `accessToken` (15 minutes), `refreshToken` (30 days), `role`, and `permissions` (array of granted permission keys). Store `role` + `permissions` to show/hide UI (see [Section 13.5](#135-frontend-showing--hiding-ui)).
- **Session Refresh (`POST /auth/refresh-token`):** Pass `{ "refreshToken": "..." }` when access token expires (`code: "TOKEN_EXPIRED"`).
- **Listing Users (`GET /api/users`):** Central Admin and National Head can view all provisioned users, including their plain-text decrypted passwords.
- **Updating Users (`PUT /api/users/:id`):** Central Admin can update name, email, password, role, zone, cluster, centres, and active status.
- **Reporting Incidents (`POST /api/add-incident`):** Any authenticated user logs an incident in their centre; Case ID (`INC-YYYYMMDD-XXXX`) and SLA deadline are generated automatically.
- **Feedback Team:** add `"Feedback Team"` to role dropdowns and role filters. Bulk upload uses `POST /api/users/bulk-import-feedback-team` (see [Section 6.6](#66-bulk-importing-feedback-team-members-post-apiusersbulk-import-feedback-team)). Hide incident edit / status / close buttons for Feedback Team unless their `permissions` include `incidents.update` (or `incidents.close_any` for closing).
- **Permission management screen:** Central-only. Uses `GET /api/permissions`, `GET /api/users/:id/permissions`, `PUT /api/users/:id/permissions` (see [Section 13](#13-per-user-permission-system-central-admin-grants)).
- **Always handle HTTP 403:** the backend is the source of truth. Hiding buttons is only for UX; show the returned `message` if a 403 occurs.

---

## 9. Personnel Transitions, Staff Replacement & Incident Continuity Model

A common enterprise challenge is handling **promotions, resignations, and replacements** without losing incident history or violating peer privacy.

### 9.1 Principle: Incident Records Belong to Centres and Zones, Not Personal IDs
In this architecture, every incident is stored against:
- `centreName` (e.g. `"Bandra Centre"`)
- `zone` (e.g. `"West"`)
- `state` (e.g. `"Maharashtra"`)

It is **NOT** restricted to a single ephemeral user's ID. When users log in, the backend dynamically queries data based on their active assignments:

| Role | Incident Query Filter | How Transitions Work |
|---|---|---|
| **AOM** | `{ centreName: { $in: user.centres } }` | If AOM 1 resigns and AOM 2 is assigned to `"Bandra Centre"`, AOM 2 **immediately sees all past, open, and closed incidents** for Bandra Centre. |
| **BM** | `{ $or: [{ cluster: user.cluster }, { centreName: { $in: user.centres } }] }` | If a BM changes, the new BM sees all centres and incidents in that cluster. |
| **RSO** | `{ $or: [{ zone: user.zone }, { region: user.zone }] }` | A new RSO immediately sees all clusters and centres in that zone. |
| **National Head** | `{}` (No filter restrictions) | Promoted staff or new National Heads immediately see all 23 states and ~2,000 centres nationally. |
| **Central Admin** | `{}` (Full software control) | Full administrative oversight across all zones, centres, users, and audit logs. |

### 9.2 Practical Transition Scenarios

#### Scenario A: Frontline AOM Resignation or Promotion
1. **Old AOM Leaves / Is Promoted:** Central Admin soft-deletes the old account (`DELETE /api/users/:id`) or updates their role.
2. **Centres Freed:** The assigned centres (e.g. `"Bandra Centre"`, `"Juhu Centre"`) are automatically released.
3. **New AOM Provisioned:** Central Admin provisions a new AOM (e.g. `@aom_pooja`) and assigns those centres:
   ```json
   {
     "name": "Pooja Verma",
     "username": "aom_pooja",
     "email": "pooja@lighthouse.com",
     "phone": "9876543299",
     "password": "Password@123",
     "role": "AOM",
     "zone": "West",
     "centres": ["Bandra Centre", "Juhu Centre"]
   }
   ```
4. **Immediate Visibility:** When Pooja logs in and calls `GET /api/get-incidents`, she sees every incident previously logged at Bandra and Juhu centres. No data is lost.

#### Scenario B: Business Manager (BM) Transition & Cluster Handover
- If a BM leaves or is promoted:
  1. Central Admin soft-deletes the BM account (`DELETE /api/users/:id`), freeing the cluster (e.g. `"Mumbai Cluster"`).
  2. Central Admin provisions a new BM (e.g. `@bm_siddharth`) with `"cluster": "Mumbai Cluster"`.
  3. The new BM **instantly inherits supervision of all AOMs and centres** belonging to `"Mumbai Cluster"` without needing manual centre-by-centre reconfiguration!
  4. The new BM can inspect all supervised AOMs anytime via `GET /api/clusters/:id/aoms`.

#### Scenario C: RSO or National Head Transition
- If the National Head leaves, their account is soft-deleted. A new National Head account is created.
- The new National Head immediately accesses the National Dashboard, Zone comparison, and all incident logs nationally.

---

## 10. 3-Tier Master Data Setup: Zone -> Cluster -> Centre

To make the system fully scalable, master entities are organized hierarchically:

```
        [Zone Master (POST /api/zones)]
             │  (Supervised by RSO)
             ▼
      [Cluster Master (POST /api/clusters)]
             │  (Supervised by BM)
             ▼
   [Centre / School Master (POST /api/centres)]
             │  (Managed locally by AOM)
             ▼
  [Incident Reporting (POST /api/add-incident)]
```

### 10.1 Zone Master Endpoints (`/api/zones`)
- `POST /api/zones`: Create an administrative zone.
  ```json
  {
    "name": "West",
    "code": "ZN-WEST",
    "description": "Western Operational Zone",
    "states": ["Maharashtra", "Goa", "Gujarat"]
  }
  ```
- `GET /api/zones`: Lists all zones, automatically enriched with:
  - `centreCount`: Total active centres under this zone.
  - `activeRSO`: Details of the active Regional Safety Officer assigned to this zone (`name`, `username`, `email`, `phone`).
- `GET /api/zones/:id`: Single zone details with its constituent centres.
- `PUT /api/zones/:id`: Update zone details.
- `DELETE /api/zones/:id`: Soft delete zone (blocked if active centres remain attached).

### 10.2 Cluster Master Endpoints (`/api/clusters`) (For Business Managers)
- `POST /api/clusters`: Create an administrative cluster under a parent zone.
  ```json
  {
    "name": "Mumbai Cluster",
    "code": "CL-MUM",
    "zone": "West",
    "description": "Mumbai Metropolitan Area Cluster"
  }
  ```
- `GET /api/clusters`: Lists all clusters, automatically enriched with:
  - `assignedBM`: Active Business Manager details (`name`, `username`, `email`, `phone`).
  - `centreCount`: Total centres belonging to this cluster.
  - `centres`: Array of centre names.
  - `aomCount`: Count of unique AOMs managing centres in this cluster.
  - `supervisedAOMs`: List of AOMs handling centres in this cluster.
- `GET /api/clusters/:id`: Single cluster details with assigned BM, constituent centres, and supervised AOMs.
- `GET /api/clusters/:id/aoms`: Returns all Area Operations Managers (AOMs) supervised by this cluster's BM.
- `PUT /api/clusters/:id`: Update cluster details. Automatically syncs Centre and BM records if the cluster name changes.
- `DELETE /api/clusters/:id`: Soft delete cluster (blocked if active centres remain attached).

### 10.3 Centre / School Master Endpoints (`/api/centres`)
- `POST /api/centres`: Create a pre-K centre under a cluster, zone, and state.
  ```json
  {
    "name": "Bandra Centre",
    "code": "C-BND-01",
    "cluster": "Mumbai Cluster",
    "zone": "West",
    "state": "Maharashtra",
    "city": "Mumbai",
    "contactPhone": "022-26400111"
  }
  ```
- `GET /api/centres`: Lists centres filterable by `zone`, `state`, `cluster`, `search=`, and `unassigned=true` (centres without an AOM). Automatically enriches each centre with its currently assigned active AOM.
- `GET /api/centres/:id`: Single centre details with assigned AOM and total incident count.
- `PUT /api/centres/:id`: Update centre details. Automatically syncs assigned AOMs if the centre name changes.
- `DELETE /api/centres/:id`: Soft delete centre. Automatically pulls the centre from any assigned AOM's allocation.

---

## 11. User Soft Delete & Conflict-Safe Restoration Lifecycle

### 11.1 Soft Delete (`DELETE /api/users/:id`)
- Sets `isDeleted: true`, `isActive: false`, `deletedAt: new Date()`, `deletedBy: adminId`.
- **Frees Centres:** Empties `centres: []` and preserves them in `previousCentres: [...]` so replacement staff can be assigned immediately.
- **Prefixes Credentials:** Prefixes `username` and `email` with `deleted_<timestamp>_` to prevent database index collisions if a new account is registered with the same name.

### 11.2 Trashed Accounts List (`GET /api/users/deleted`)
- Accessible by Central Admin and National Head.
- Displays original usernames, emails, roles, deleted timestamps, and released centre assignments.

### 11.3 Conflict-Safe Restore (`PUT /api/users/:id/restore`)
When an administrator attempts to restore a soft-deleted user, the backend performs 3 automated safety checks:

1. **Username Collision Check:** If another active user was created with this username while the account was deleted:
   ```json
   {
     "success": false,
     "message": "Cannot restore: An active user with username '@karan_aom' already exists (Karan Patel, role: AOM). To restore this user, either rename or delete the existing active user first.",
     "conflictType": "USERNAME_EXISTS"
   }
   ```
2. **Email Collision Check:** If another active user registered with this email, the restore is blocked with an explicit conflict message.
3. **1-AOM Centre Exclusivity Check:** If the user is an `AOM` and their original centres (`previousCentres`) were reassigned to another active AOM, the restore is blocked with an allocation conflict message:
   ```json
   {
     "success": false,
     "message": "Cannot restore AOM with original centres: Centre allocation conflict. Conflicting assignments: Pooja (@aom_pooja) currently manages: Bandra Centre. Please provide new unassigned centres or reassign existing active AOMs first.",
     "conflictType": "CENTRE_ALLOCATION_CONFLICT"
   }
   ```
4. **Successful Restore:** If all checks pass, the account is restored to `isActive: true`, credentials are restored to their original values, and previous centre allocations are re-established.

---

## 12. Comprehensive Incident Reports & Multi-Filter Query Reference

The incident reporting system (`GET /api/get-incidents` and `GET /api/incident-reports`) supports extensive filtering across the entire hierarchy:

### Query Parameters

| Parameter | Type | Example | Description |
|---|---|---|---|
| `zone` | String | `zone=West` | Filter by operational zone |
| `centreName` / `schoolName` | String | `centreName=Bandra Centre` | Filter by specific centre/school |
| `state` | String | `state=Maharashtra` | Filter by Indian state |
| `cluster` | String | `cluster=Mumbai Cluster` | Filter by BM cluster |
| `severity` | String | `severity=Critical` | Filter by `Low`, `Medium`, `High`, or `Critical` |
| `status` | String | `status=Open` | Filter by `Open`, `In Progress`, `Resolved`, or `Closed` |
| `incidentType` | String | `incidentType=POCSO` | Filter by incident type |
| `startDate` | String | `startDate=2026-01-01` | Start of date range (YYYY-MM-DD) |
| `endDate` | String | `endDate=2026-03-31` | End of date range (YYYY-MM-DD) |
| `search` / `q` | String | `search=playground` | Multi-field search across Case ID, description, centre, reporter, and state |
| `includeStats` | Boolean | `includeStats=true` | Returns summary breakdown counters alongside incident records |
| `page` & `limit` | Integer | `page=1&limit=20` | Pagination controls |

### Example Reports Response (`GET /api/incident-reports?zone=West`):

```json
{
  "success": true,
  "total": 42,
  "page": 1,
  "limit": 10,
  "summary": {
    "total": 42,
    "open": 8,
    "inProgress": 4,
    "resolved": 12,
    "closed": 18,
    "critical": 3,
    "high": 9,
    "medium": 15,
    "low": 15
  },
  "data": [
    {
      "caseId": "INC-20261113-1001",
      "incidentType": "POCSO",
      "severity": "Critical",
      "zone": "West",
      "state": "Maharashtra",
      "centreName": "Bandra Centre",
      "status": "Open",
      "escalationOwner": "Central",
      "sla": "2 hours (immediate)",
      "date": "2026-11-13T10:00:00.000Z"
    }
  ]
}
```

---

## 13. Per-User Permission System (Central Admin Grants)

Central Admin can give **any user of any role** (AOM, BM, RSO, National Head, Feedback Team) extra permissions **without changing their role**. A granted permission unlocks that action for that one user only.

- `Central` / `superAdmin` already hold **every** permission by role; they never need grants and cannot be given any.
- **Only Central** can grant or revoke permissions. This ability can never be delegated.
- Changes apply on the user's **next request** (no re-login needed for the backend). The frontend should re-read permissions (re-login or refresh the user's own permissions; see 13.5) to update the UI.
- Every grant / revoke is written to the audit log as `USER_PERMISSIONS_UPDATED`.

### 13.1 Permission Catalog

| Key | Group | What it unlocks |
|---|---|---|
| `users.view` | Users | List all users across every zone (`GET /api/users`). Passwords stay hidden unless the user is Central / National Head. |
| `users.create` | Users | Create user accounts (`POST /api/users`). Cannot create `Central` accounts. |
| `users.update` | Users | Edit users (`PUT /api/users/:id`). Cannot edit Central accounts or assign the `Central` role. |
| `users.delete` | Users | Soft-delete / restore users and view the deleted list (`DELETE /api/users/:id`, `PUT /api/users/:id/restore`, `GET /api/users/deleted`). |
| `users.status` | Users | Activate / deactivate / unlock (`PUT /api/users/:id/status`, `PUT /api/users/:id/unlock`). |
| `users.reset_password` | Users | Reset other users' passwords without their old password (`PUT /api/users/:id/reset-password`, `POST /auth/reset-password` with `userId`). |
| `users.bulk_import` | Users | Bulk import RSOs / BMs / Feedback Team (`POST /api/users/bulk-import-rso`, `POST /api/users/bulk-import-bm`, `POST /api/users/bulk-import-feedback-team`). |
| `zones.manage` | Master Data | Create / edit / delete / restore / bulk import zones, view deleted zones. |
| `clusters.manage` | Master Data | Create / edit / delete / restore / bulk import clusters, view deleted clusters. |
| `centres.manage` | Master Data | Create / edit / delete / restore centres, view deleted centres. |
| `data.view_all` | Incidents | National data scope: incidents, dashboards, zones, clusters and centres across **all** zones (instead of the role's own area). Role-based closure limits still apply. |
| `incidents.update` | Incidents | Edit incidents and change their status (`PUT /api/update-incident/:id`, `PUT /api/update-incident-status/:id`). **Only Feedback Team needs this**; other roles can already edit incidents in their own scope. |
| `incidents.close_any` | Incidents | Close incidents of **any** severity, overriding the escalation-matrix closure rule (Section 5). |
| `incidents.delete` | Incidents | Permanently delete incidents (`DELETE /api/delete-incident/:id`). |
| `audit_logs.view` | Incidents | View the audit trail (`GET /api/audit-logs`). |

**Safety rule:** a user holding any delegated user-management permission can **never** act on a Central account (edit, delete, restore, deactivate, unlock, reset password) and can never create or promote anyone to `Central`. These attempts return HTTP 403: `"Access denied: Only Central administrators can manage Central accounts."`

### 13.2 Get the Permission Catalog (Central only)
Use this to build the permission checkboxes; don't hard-code the list.
```http
GET /api/permissions
Authorization: Bearer <central_admin_token>
```
```json
{
  "success": true,
  "total": 15,
  "data": [
    { "key": "users.view", "group": "Users", "description": "List all users across every zone (passwords stay hidden)." },
    { "key": "users.create", "group": "Users", "description": "Create user accounts (cannot create Central accounts)." }
  ]
}
```

### 13.3 Get One User's Permissions
Central can read anyone's; every user can read their **own** (useful to refresh the UI after a grant).
```http
GET /api/users/:id/permissions
Authorization: Bearer <token>
```
```json
{
  "success": true,
  "data": {
    "id": "665f1c...",
    "name": "BM Siddharth",
    "username": "bm_siddharth",
    "role": "BM",
    "hasAllPermissions": false,
    "permissions": ["users.view", "audit_logs.view"],
    "permissionsUpdatedAt": "2026-12-15T09:30:00.000Z",
    "permissionsUpdatedBy": { "_id": "665e...", "name": "Central Admin", "username": "central" }
  }
}
```
For a Central user, `hasAllPermissions` is `true` and `permissions` lists every key.

### 13.4 Grant / Revoke Permissions (Central only)
`PUT /api/users/:id/permissions` accepts **either** form:

**Replace the full list** (recommended for a checkbox screen; `[]` revokes everything):
```json
{ "permissions": ["users.view", "users.create", "audit_logs.view"] }
```

**Add / remove specific keys:**
```json
{ "grant": ["incidents.close_any"], "revoke": ["users.create"] }
```

Success response:
```json
{
  "success": true,
  "message": "Permissions for bm_siddharth updated successfully.",
  "data": {
    "id": "665f1c...",
    "name": "BM Siddharth",
    "username": "bm_siddharth",
    "role": "BM",
    "permissions": ["users.view", "audit_logs.view", "incidents.close_any"],
    "granted": ["incidents.close_any"],
    "revoked": ["users.create"],
    "permissionsUpdatedAt": "2026-12-15T09:30:00.000Z"
  }
}
```

Errors:
| HTTP | When | Message |
|---|---|---|
| 400 | Unknown permission key | `"Invalid permission(s): make.me.admin. Allowed: users.view, ..."` (also returns `invalid: [...]`) |
| 400 | No `permissions` / `grant` / `revoke` in body | `"Provide 'permissions' (full list) or 'grant' / 'revoke' arrays."` |
| 400 | Target user is Central | `"Central administrators already hold every permission by role; nothing to grant."` |
| 403 | Requester is not Central | `"Only Central administrators can grant or revoke user permissions."` |
| 404 | User not found / deleted | `"User not found."` |

Permission keys are case-insensitive and trimmed (`" USERS.VIEW "` → `users.view`). Duplicates are removed.

`permissions` is also accepted in `POST /api/users` and `PUT /api/users/:id` bodies (Central only), and returned on each user object from `GET /api/users`.

### 13.5 Frontend: Showing / Hiding UI
Login (`POST /auth/login`) returns the user's grants:
```json
{
  "success": true,
  "accessToken": "...",
  "role": "BM",
  "permissions": ["users.view", "audit_logs.view"]
}
```

Suggested helper:
```js
const isCentral = (user) => user.role === "Central" || user.role === "superAdmin";
const can = (user, permission) => isCentral(user) || (user.permissions || []).includes(permission);

// Examples
can(user, "users.create");      // show "Add User" button
can(user, "audit_logs.view");   // show Audit Logs menu
can(user, "zones.manage");      // show zone create/edit/delete actions
```

Role defaults still apply without any grant. For example, RSO / BM can already list users in their area, and every role except Feedback Team can already edit incidents in its scope. So combine role checks with `can()`:
```js
const canEditIncident = (user) =>
  user.role !== "Feedback Team" || can(user, "incidents.update");
```

**Keeping the UI in sync:** after Central changes a user's permissions, that user's backend access updates immediately, but their stored `permissions` in the frontend only update on next login. To refresh without re-login, call `GET /api/users/<ownId>/permissions` (e.g. on app load or page focus).

**Permission management screen (Central only):**
1. Load `GET /api/permissions` → render checkboxes grouped by `group`.
2. Load `GET /api/users/:id/permissions` → pre-tick the user's current keys (disable the screen if `hasAllPermissions` is `true`).
3. Save with `PUT /api/users/:id/permissions` and `{ "permissions": [ticked keys] }`.
