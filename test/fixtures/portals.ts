/** Synthetic portal responses that follow the markup the official portals use. */

export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
export const PDF = new TextEncoder().encode("%PDF-1.7\n%fixture\n");

export const DISTRICT_CNR = "DLNT010123762023";
export const HIGH_CNR = "DLHC010112222023";
export const SUPREME_CNR = "SCIN010067792025";

export const districtCaptchaDiv = `<img id="captcha_image" src="/ecourtindia_v6/vendor/securimage/securimage_show.php?abc123" alt="CAPTCHA">`;

export const districtPage = `<html><head><script src="/ecourtindia_v6/js/components.js?v=1"></script></head>
<body><input type="hidden" name="base_url" id='base_url' value="/ecourtindia_v6">
<div id="div_captcha_cnr">${districtCaptchaDiv}</div>
<input type="hidden" name="app_token" id='app_token' value=""></body></html>`;

export const districtScript = `function ajaxCall(jsonobj)
{
	var delimeter="fixturedelim";
	$.ajax({
		type: "POST",
		headers: {
        "delimeter": delimeter,
			"FixtureHdr":delimeter
		},
	});
}`;

export const districtPending = `<h2 class='h4' id='chHeading'>DISTRICT JUDGE</h2>
<h3 class='h2class'>Case Details</h3><table class="table case_details_table table-bordered"><tbody>
<tr><th>Case Type</th><td colspan='3'>CS - Civil Suit</td></tr>
<tr><th>Filing Number</th><td>100/2023 &nbsp;</td><th>Filing Date</th><td> 10-01-2023 </td></tr>
<tr><th><b>CNR Number</b></th><td colspan='2'><span>${DISTRICT_CNR}</span><em> (Note the CNR number for future reference)</em></td><td></td></tr>
</tbody></table>
<h3 class="h2class">Case Status</h3>
<table class="table case_status_table table-bordered"><tbody>
<tr><th scope='row'>First Hearing Date</th><td>12th January 2023</td></tr>
<tr><th scope='row'>Next Hearing Date</th><td><strong>15th January 2027</strong></td></tr>
<tr><td id='cs3'><strong>Case Stage </strong></td><td headers='cs3'><strong>Evidence</strong></td></tr>
</tbody></table>
<h3>Case History</h3></div><table class="history_table table " class="history_table"><thead><th>Judge</th><th>Business on Date</th><th>Hearing Date</th><th>Purpose of Hearing</th></thead><tbody>
<tr><td>Judge A</td><td><a href='#' onclick=viewBusiness('1','2','20270115','${DISTRICT_CNR}')>01-12-2026</a></td><td>15-01-2027</td><td>Evidence</td></tr>
<tr><td>Judge A</td><td><a href='#' onclick=viewBusiness('1','2','20261201','${DISTRICT_CNR}')>05-10-2026</a></td><td>01-12-2026</td><td>Evidence</td></tr>
</tbody></table></tbody></table>
<table id='orderheading'><tr><td><br/><h3 class='h2class'>Interim Orders</h3></td></tr></table>
<table class="order_table table "><tr><th>&nbsp;Order Number</th><th>&nbsp;Order Date</th><th>&nbsp;Order Details </th></tr>
<tr><td>&nbsp;1</td><td>&nbsp;05-10-2026</font></td><td colspan='3'><span><a href='#' aria-label= 'Interim Orders | Order' onclick=displayPdf('nv1','cv1','cc1','fn1','')><font> &nbsp; Copy of Order </font></a></td></tr>
<tr><td>&nbsp;2</td><td>&nbsp;01-12-2026</font></td><td colspan='3'><span><a href='#' onclick=displayPdf('nv2','cv2','cc2','fn2','')><font> &nbsp; Copy of Order </font></a></td></tr>
</table>`;

export const districtDisposed = districtPending.replace(
  /<tr><th scope='row'>Next Hearing Date[\s\S]*?<\/tr>\s*<tr><td id='cs3'>[\s\S]*?<\/tr>/,
  `<tr><th>Decision Date</th><td><strong>01st December 2026</strong></td></tr><tr><td id='cs3'><strong>Case Status </strong></td><td><strong>Case disposed</strong></td></tr>`,
);

export const highPage = `<html><body><span id='captcha_container_2'>
<img id="captcha_image" src="/hcservices/securimage/securimage_show.php?def456" alt="CAPTCHA Image">
<input name="captcha" id="captcha"></span><input type="text" name="cino" id='cino'></body></html>`;

export const highPending = `<html><head><style>.table_r{border:1px solid red}</style></head><body>
<h2 class='h2class'>Case Details</h2></label></span><table class='table case_details_table'>
<tr><td><label>Filing Number</label></td><td>WP /1/2023</td><td><label>Filing Date</label></td><td> 05-01-2023</td></tr><br />
<tr><td><label><strong>CNR Number</strong></label></td><td colspan='3'><strong>DLHC01-011222-2023</strong></td></tr></table></div>
<h2 class='h2class'>Case Status</h2><table class='table_r table text-left'>
<tr><td><label><strong>First Hearing Date </strong></td><td><strong>10th January 2023</strong></label></span></td></tr>
<tr><td><label><strong>Next Hearing Date</strong></td><td><strong>20th February 2027</strong></label></td></tr>
<tr><td><label><strong>Stage of Case </strong></td><td><strong>ADMISSION</strong></label></td></tr></table></div>
<h2 class='h2class'>Case History</h2><table class="history_table">
<tr><th>Cause List Type </th><th>Judge</th><th>Business on Date</th><th>Hearing Date</th><th>Purpose of Hearing</th></tr>
<tr><td>DAILY LIST</td><td></td><td><a href='#' onclick=viewBusiness('1')> </a></td><td>10-01-2023</td><td>FRESH</td></tr>
<tr><td>DAILY LIST</td><td>Judge B</td><td><a href='#' onclick=viewBusiness('1')>11-11-2026 </a></td><td>20-02-2027</td><td>ADMISSION</td></tr>
</table>
<table id='orderheading'><tr><td><br/><h2 class='h2class'>Orders </h2></td></tr></table>
<table class="order_table" ><tr><td><font><strong> &nbsp;Order Number</strong></font></td><td><strong>Order on</strong></td><td><strong>Judge</strong></td><td><strong>Order Date </strong></td><td><strong>Order Details </strong></td></tr>
<tr><td>&nbsp;1</td><td>&nbsp;WP/1/2023 </td><td>Judge B</td><td>&nbsp;11-11-2026</font></td><td colspan='3'><a target='_blank' href ='cases/display_pdf.php?filename=tok%2Fen&caseno=WP/1/2023&cCode=1&cino=${HIGH_CNR}&&appFlag=' ></font> <font> &nbsp;View <span></span></font></a></td></tr>
</table></body></html>`;

export const highDisposed = highPending.replace(
  /<tr><td><label><strong>Next Hearing Date[\s\S]*?<\/tr>\s*<tr><td><label><strong>Stage of Case[\s\S]*?<\/tr>/,
  `<tr><td><strong>Decision Date</strong></td><td><strong>11th November 2026</strong></td></tr><tr><td><strong>Case Status </strong></td><td><strong>Case disposed</strong></td></tr>`,
);

export const supremePage = `<html><body><form action="#" method="GET" id="sciapi-services-case-status-cnr-no">
<input required type="text" name="cnr_no" id="cnr_no" value="">
<img class="siwp_captcha_image" id="siwp_captcha_image_0" src="https://www.sci.gov.in/?_siwp_captcha&amp;id=0000000000000000000000000000000000000000"/>
<input type="hidden" id="input_siwp_captcha_id_0" name="scid" value="0000000000000000000000000000000000000000" /><input type="hidden" name="tok_fixture" value="fixture-tok-value"/><input class="enter-captcha" name="siwp_captcha_value" type="text" />
<input type="hidden" id="sci_form_nonce" name="sci_form_nonce" value="fixturenonce" /><input type="hidden" name="_wp_http_referer" value="/case-status-cnr-number/" />
<input type="hidden" name="_form_time" value="1798442114">
<input type="hidden" name="_form_signature" value="fixture-signature">
<input type="submit" value="Search" name="submit"><input type="hidden" name="es_ajax_request" value=1></form></body></html>`;

export const supremeResults = JSON.stringify({
  success: true,
  data: {
    resultsHtml: `<table><thead><tr><th>Diary Number</th><th>Status</th></tr></thead><tbody>
<tr id="cnr67792025" data-diary-no="6779" data-diary-year="2025"><td>6779/2025</td><td>PENDING</td><td><a class="viewCnrDetails" href="#">View</a></td></tr></tbody></table>`,
  },
});

export const supremeFailure = (message: string) => JSON.stringify({ success: false, data: JSON.stringify({ message }) });

export const supremeDetails = (status: string, tentative = "10-02-2027 (Computer generated)") => `<table class="caseDetailsTable"><tbody>
<tr><td>Diary Number</td><td>6779/2025 Filed on 01-02-2025 <span class="caseStatus">PENDING</span></td></tr>
<tr><td>Case Number</td><td>C.A. No. 000100 / 2025</td></tr>
<tr><td>CNR Number</td><td>${SUPREME_CNR}</td></tr>
<tr><td>Present/Last Listed On</td><td>20-11-2026 [HON'BLE JUDGE C]</td></tr>
<tr><td>Tentatively case may be listed on (likely to be listed on)</td><td>${tentative}</td></tr>
<tr><td>Status/Stage</td><td>${status}</td></tr>
</tbody></table>
<table class="caseDetailsTable"><thead><tr class="caseDetailsTabHeading" data-diary-no="6779" data-diary-year="2025" data-tab-name="listing_dates"><td><button>Listing Dates</button></td></tr></thead><tbody></tbody></table>
<table class="caseDetailsTable"><thead><tr class="caseDetailsTabHeading" data-diary-no="6779" data-diary-year="2025" data-tab-name="judgement_orders"><td><button>Judgement/Orders</button></td></tr></thead><tbody></tbody></table>`;

export const supremeListing = `<tr><td colspan="2"><table>
<tr><th>CL Date</th><th>Misc./Regular</th><th>Stage</th></tr>
<tr><td>20-11-2026</td><td>Misc.</td><td>Motion</td></tr>
<tr><td>02-09-2026</td><td>Misc.</td><td>Motion</td></tr></table></td></tr>`;

export const supremeOrders = `<tr><td><table>
<tr><td><a href="https://api.sci.gov.in/supremecourt/2025/6779/6779_2025_1_2_3_Order_20-Nov-2026.pdf">20-11-2026</a> [ROP - of Main Case]</td></tr>
<tr><td><a href="https://www.sci.gov.in/view-pdf/?diary_no=67792025&amp;type=o&amp;order_date=2026-09-02&amp;from=case_status">02-09-2026</a></td></tr>
<tr><td><a href="https://example.com/evil.pdf">01-01-2026</a></td></tr>
</table></td></tr>`;
