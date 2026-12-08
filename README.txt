hcooper Fixed Unrestricted Edition
=================================

Changes included in hcooper_fixed:
1. Scrollable windows & 5,000+ link handling (zero caps):
   - Virtual-scrolled reference list inside a fixed-height scrollable box so all 5,000+ links and Fetch buttons remain available with minimal active DOM nodes.
   - Toggleable Text Box URL View for inspecting, copying, or fetching all returned URLs with single-element DOM overhead.
   - Scrollable response ledger container with expand toggle and no row/reference/file limits.
2. Instant Stop & IndexedDB staging:
   - Clicking Stop immediately marks remaining queued items and exits the run loop instead of stepping through thousands of unsent items.
   - Optional IndexedDB staging persists completed rows and manifest metadata locally across reloads/aborts, paired with deduplication sets for refs and files.
3. Performance & reliability fixes:
   - Cached row index (_index) and file byte lengths (_bytes) to avoid O(n^2) scans and repeated base64 decodes.
   - Case-insensitive Content-Type header lookup, token expiration check before requests, and deep cloning for Fresh repeat.
