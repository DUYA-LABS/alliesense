# Mapping extra HubSpot properties

By default Alliesense syncs these fields:

| Object | Properties (column) |
| --- | --- |
| Contacts | email, firstname (first_name), lastname (last_name), phone, jobtitle (job_title), lifecyclestage (lifecycle_stage), and the company association (`company_id`) |
| Companies | name, domain, industry, city, country |

To sync more properties, write a JSON file and set `MAPPING_FILE` to its path:

```json
{
  "contacts": { "extraFields": [{ "column": "lead_status", "property": "hs_lead_status" }] },
  "companies": { "extraFields": [{ "column": "employees", "property": "numberofemployees", "type": "number" }] }
}
```

- `type` is `text` (default), `number` or `boolean`.
- Column names are lower-case letters, digits and `_`; property names are HubSpot's internal names.
- New columns are added on the next start; existing data is not touched.
