import type { MockUi } from './hubspot/mock.js';

/** A small, realistic CRM for the demo: what a sales team would have in HubSpot. */
export function seedHubSpot(ui: MockUi): { companies: number; contacts: number } {
  const companies = [
    { name: 'Northwind Traders', domain: 'northwind.example', industry: 'WHOLESALE', city: 'Seattle', country: 'United States' },
    { name: 'Lakeside Clinics', domain: 'lakesideclinics.example', industry: 'HOSPITAL_HEALTH_CARE', city: 'Kampala', country: 'Uganda' },
    { name: 'Brightpath Logistics', domain: 'brightpath.example', industry: 'LOGISTICS_AND_SUPPLY_CHAIN', city: 'Rotterdam', country: 'Netherlands' },
    { name: 'Copperleaf Studio', domain: 'copperleaf.example', industry: 'DESIGN', city: 'London', country: 'United Kingdom' },
  ];
  const ids = companies.map((c) => ui.create('companies', c));
  const people: [string, string, string, string, number, string][] = [
    ['Maya', 'Chen', 'maya.chen@northwind.example', 'Head of Procurement', 0, 'customer'],
    ['Daniel', 'Okafor', 'daniel@northwind.example', 'Operations Manager', 0, 'customer'],
    ['Grace', 'Nakato', 'grace.nakato@lakesideclinics.example', 'Finance Director', 1, 'opportunity'],
    ['Peter', 'Ssali', 'peter@lakesideclinics.example', 'IT Lead', 1, 'salesqualifiedlead'],
    ['Sanne', 'de Vries', 'sanne@brightpath.example', 'COO', 2, 'lead'],
    ['Tom', 'Becker', 'tom.becker@brightpath.example', 'Fleet Manager', 2, 'lead'],
    ['Amelia', 'Hart', 'amelia@copperleaf.example', 'Founder', 3, 'customer'],
    ['Leo', 'Marsh', 'leo@copperleaf.example', 'Designer', 3, 'subscriber'],
  ];
  for (const [first, last, email, title, co, stage] of people) {
    const id = ui.create('contacts', { firstname: first, lastname: last, email, jobtitle: title, lifecyclestage: stage, phone: null });
    ui.associate(id, ids[co]!);
  }
  return { companies: companies.length, contacts: people.length };
}
