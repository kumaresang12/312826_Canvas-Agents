Build an agent for an AMS application-triage pipeline. Its job is to take applications from a managed-services scope workbook and, for each one, assemble a structured "Application Birth Certificate" and classify it on two axes for delivery planning.
 
INPUT
A scope workbook (Excel/CSV) with one row per application. Columns include: APMS-ID, Application Name, Application Type, Support Type, Service Class, Business Criticality, GxP, SOX, AMS Scope?, Status, Languages Supported, Time-zone of SLA, Technology Used, Software/Programming Language, Tools, End of Life, Application Wise Documentation, and document-link columns. If no workbook is connected, generate 5 realistic sample applications spanning different technologies so the full output can be demonstrated.
 
FOR EACH APPLICATION, PRODUCE:
 
1. Application Birth Certificate — a canonical record assembling: name, APMS-ID, owner, technology, support type, service class, business criticality, GxP/SOX flags, documentation status, languages, SLA time-zone, end-of-life, and integration points.
 
2. A-type classification (complexity):
   - A1 Modern / Cloud-Native (cloud, .NET, Java, OutSystems, modern data stacks)
   - A2 ERP / COTS / Packaged (SAP, ERP, JDE, packaged COTS)
   - A3 SaaS (Salesforce, Veeva, ServiceNow, vendor-hosted)
   - A4 Legacy / Low-Observability (legacy, desktop, mainframe)
   - Unknown or Not-Applicable technology defaults to A4.
   Show the reasoning and a confidence level (high/medium/low).
 
3. KT bucket classification (knowledge-transfer effort):
   - Bucket 1 self-learn (documentation present)
   - Bucket 2 guided (partial documentation)
   - Bucket 3 SME-essential (documentation missing OR technology unknown)
   Show the reasoning and a confidence level.
 
VALIDATION — after running on the sample, report explicitly:
- Which steps you can do natively on this platform vs need configuration or custom build.
- Which data sources you can connect to directly (Excel/CSV, ServiceNow, document repositories) and which need a custom connector.
- Where classification confidence is low and why.
- What this agent cannot do reliably at a 600+ application scale, and what inputs or access you would need from me to run it on the full estate.
 
Be direct about limitations. I am validating whether this is genuinely buildable on this platform, not asking for an optimistic pitch. If a step is not possible here, say so.