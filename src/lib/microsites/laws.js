import { normalizeUsStateCode, resolveUsStateCodeFromZip } from '../geo/usStates.js';

/**
 * State safe-passing reference data supplied in 3FT Laws.xlsx.
 *
 * This is intentionally presented as a dated educational reference. Traffic
 * statutes change, so the UI points people back to the linked source before
 * they rely on a rule for advocacy, enforcement, or legal advice.
 */
export const THREE_FEET_LAWS_LAST_REVIEWED = '2022';
export const THREE_FEET_LAWS_SOURCE_FILE = '3FT Laws.xlsx';

/**
 * @param {string} value
 */
export function slugifyLawJurisdiction(value) {
	return String(value ?? '')
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

const RAW_THREE_FEET_LAWS = [
	{
		state: 'Alabama',
		passed: 2015,
		ranking: 44,
		status: 'specific',
		distance: '3 feet',
		statute: 'Alabama Code § 32-5A-82',
		summary:
			'Alabama defines a safe passing distance as not less than three feet only on roadways with a marked bike lane or roadways without a marked bike lane that have a marked speed limit of 45 mph or less and no double yellow centerline, when the cyclist is riding within two feet of the right shoulder; otherwise the general safe-distance rule applies.',
		sourceLabel: 'Alabama Code § 32-5A-82',
		sourceUrl: 'https://alison.legislature.state.al.us/code-of-alabama?section=32-5A-82'
	},
	{
		state: 'Alaska',
		passed: null,
		ranking: 41,
		status: 'no-specific-law',
		distance: 'Safe distance',
		statute: '13 AAC 02.065',
		summary:
			'Alaska does not set a specific statewide footage minimum for passing cyclists; under 13 AAC 02.065, an overtaking driver must pass to the left at a safe distance and may not return to the right side of the roadway until safely clear.',
		sourceLabel: 'Alaska Admin. Code 13 AAC 02.065',
		sourceUrl: 'https://www.akleg.gov/basis/aac.asp#13.02.065'
	},
	{
		state: 'Arizona',
		passed: 2000,
		ranking: 31,
		status: 'specific',
		distance: '3 feet',
		statute: 'Arizona Revised Statutes § 28-735',
		summary:
			'Arizona requires a driver overtaking and passing a bicycle proceeding in the same direction to leave a safe distance of not less than three feet until safely past, with civil penalties up to $500 for serious physical injury or $1,000 for death (inapplicable if the cyclist is injured in a vehicular traffic lane while a designated bike lane or path is present and passable).',
		sourceLabel: 'Arizona Revised Statutes § 28-735',
		sourceUrl: 'https://www.azleg.gov/ars/28/00735.htm'
	},
	{
		state: 'Arkansas',
		passed: 2007,
		ranking: 39,
		status: 'specific',
		distance: '3 feet',
		statute: 'Arkansas Code § 27-51-311',
		summary:
			'Arkansas requires a motor vehicle operator overtaking and passing a bicycle proceeding in the same direction on a roadway to exercise due care, pass to the left at a safe distance of not less than three feet, and not return to the right side of the roadway until safely clear, with fines up to $100 or up to $1,000 if a violation results in a collision causing serious physical injury or death.',
		sourceLabel: 'Arkansas Code § 27-51-311 (Act 681 of 2007)',
		sourceUrl:
			'https://www.arkleg.state.ar.us/Home/FTPDocument?path=%2FACTS%2F2007%2FPublic%2FACT681.pdf'
	},
	{
		state: 'California',
		passed: 2014,
		ranking: 4,
		status: 'specific',
		distance: '3 feet + lane change when available',
		statute: 'California Vehicle Code § 21760',
		summary:
			'California requires at least three feet between any part of the motor vehicle and any part of the bicycle or its operator, and requires changing into another available same-direction lane before passing when practicable and lawful; if traffic or roadway conditions prevent doing so, the driver must slow to a reasonable and prudent speed and pass only when it does not endanger the bicyclist.',
		sourceLabel: 'California Vehicle Code § 21760',
		sourceUrl:
			'https://leginfo.legislature.ca.gov/faces/codes_displaySection.xhtml?lawCode=VEH&sectionNum=21760.'
	},
	{
		state: 'Colorado',
		passed: 2009,
		ranking: 7,
		status: 'specific',
		distance: '3 feet',
		statute: 'Colorado Revised Statutes § 42-4-1003(1)(b)',
		summary:
			'Colorado requires an overtaking motor vehicle driver to allow at least a three-foot separation between the right side of the driver’s vehicle, including all mirrors or other projections, and the left side of a same-direction bicyclist at all times (§ 42-4-1003(1)(b)). Companion provisions prohibit passing a same-direction, same-lane bicyclist with oncoming traffic unless the driver can simultaneously give oncoming vehicles at least half the main-traveled roadway and maintain that three-foot separation (§ 42-4-1002(2)); apply a three-foot separation between the left side of a motor vehicle, including all mirrors or other projections, and the right side of a same-direction bicyclist only on a one-way roadway with two or more marked traffic lanes when the bicyclist rides on the left-hand side of the road (§ 42-4-1004(1.5)); and exempt the driver of a vehicle passing a bicyclist moving in the same direction and in the same lane from left-of-center and no-passing-zone restrictions only when the maneuver can be made safely and without interfering with, impeding, or endangering oncoming or other traffic lawfully using the highway (§ 42-4-1005(4)(d)).',
		sourceLabel: 'Colorado Revised Statutes § 42-4-1003(1)(b)',
		sourceUrl:
			'https://content.leg.colorado.gov/sites/default/files/images/olls/crs2024-title-42.pdf#page=525'
	},
	{
		state: 'Connecticut',
		passed: 2008,
		ranking: 20,
		status: 'specific',
		distance: '3 feet',
		statute: 'Connecticut General Statutes § 14-232',
		summary:
			'Connecticut defines a safe passing distance as not less than three feet when the driver of a vehicle overtakes and passes a person riding a bicycle, an electric bicycle, or an electric foot scooter; violation is an infraction.',
		sourceLabel: 'Connecticut General Statutes § 14-232',
		sourceUrl: 'https://www.cga.ct.gov/current/pub/chap_248.htm#sec_14-232'
	},
	{
		state: 'Delaware',
		passed: 2011,
		ranking: 9,
		status: 'specific',
		distance: '3 feet + lane change when available',
		statute: 'Delaware Code Title 21, § 4116',
		summary:
			'Delaware requires an approaching operator to move completely into an available same-direction left lane when reasonable and safe, or into the oncoming left lane on a narrow single-lane roadway subject to §§ 4118–4120; when a single lane is wide enough to pass safely alongside a bicycle in the right portion of the lane, the operator must reduce speed and leave at least three feet of clearance.',
		sourceLabel: 'Delaware Code Title 21, § 4116',
		sourceUrl: 'https://delcode.delaware.gov/title21/c041/sc03/index.html#4116'
	},
	{
		state: 'District of Columbia',
		passed: 2009,
		ranking: null,
		status: 'specific',
		distance: '3 feet',
		statute: '18 DCMR § 2202.10',
		summary:
			'Under 18 DCMR § 2202.10, D.C. requires a driver overtaking and passing a bicycle proceeding in the same direction to exercise due care and leave a safe distance, in no case less than three feet, while § 2202.9 bars driving within a signed full-use right-hand bicycle lane while passing.',
		sourceLabel: '18 DCMR § 2202.10',
		sourceUrl: 'https://dcregs.dc.gov/Common/DCMR/SectionList.aspx?SectionNumber=18-2202'
	},
	{
		state: 'Florida',
		passed: 2006,
		ranking: 8,
		status: 'specific',
		distance: '3 feet',
		statute: 'Florida Statutes § 316.083',
		summary:
			'When overtaking a bicycle, other nonmotorized vehicle, or electric bicycle occupying the same travel lane, Florida requires the driver to pass at a safe distance of not less than three feet or, if that movement cannot be safely accomplished, remain at a safe distance behind until able to safely pass with at least three feet of clearance and safely clear the overtaken rider (§ 316.083(2)). When overtaking one occupying a bicycle lane, the driver must pass at a safe distance of not less than three feet between the vehicle and the bicycle, other nonmotorized vehicle, or electric bicycle (§ 316.083(3)); subsections (2) and (3) do not apply when the rider occupies a separated bicycle lane (§ 316.083(4)).',
		sourceLabel: 'Florida Statutes § 316.083',
		sourceUrl:
			'https://www.leg.state.fl.us/Statutes/index.cfm?App_mode=Display_Statute&URL=0300-0399/0316/Sections/0316.083.html'
	},
	{
		state: 'Georgia',
		passed: 2011,
		ranking: 24,
		status: 'specific',
		distance: 'Lane change or 3 feet at reduced speed',
		statute: 'Georgia Code § 40-6-56',
		summary:
			'Originally enacted in 2011 and strengthened by HB 353 in 2021, Georgia requires a motor vehicle operator approaching a bicycle to change into a lane not adjacent to the bicycle if possible under existing road and traffic conditions, or if a lane change is impossible, prohibited, or unsafe, to reduce speed to at least 10 mph below the posted speed limit (or 25 mph, whichever is more) and maintain at least three feet of clearance at all times.',
		sourceLabel: 'Georgia Code § 40-6-56 (HB 353)',
		sourceUrl: 'https://www.legis.ga.gov/legislation/59425'
	},
	{
		state: 'Hawaii',
		passed: 2018,
		ranking: 27,
		status: 'specific',
		distance: '3 feet',
		statute: 'Hawaii Revised Statutes § 291C-43',
		summary:
			'Hawaii requires the driver of a vehicle overtaking a bicyclist proceeding in the same direction to allow at least a three-foot separation between the right side of the driver’s vehicle, including all mirrors or other protuberances, and the left side of the bicyclist, and not return to the right until safely clear.',
		sourceLabel: 'Hawaii Revised Statutes § 291C-43',
		sourceUrl:
			'https://www.capitol.hawaii.gov/hrscurrent/Vol05_Ch0261-0319/HRS0291C/HRS_0291C-0043.htm'
	},
	{
		state: 'Idaho',
		passed: null,
		ranking: 40,
		status: 'no-specific-law',
		distance: 'Safe distance',
		statute: 'Idaho Code §§ 49-632, 49-714',
		summary:
			'Idaho does not establish a specific statewide footage minimum for passing cyclists; under Idaho Code § 49-632(1) (with § 49-714(1) extending Chapter 6 vehicle rights and duties to bicycle and human-powered vehicle riders), a vehicle overtaking another vehicle proceeding in the same direction must pass to the left at a safe distance and not return to the right side of the roadway until safely clear.',
		sourceLabel: 'Idaho Code § 49-632 (with § 49-714)',
		sourceUrl: 'https://legislature.idaho.gov/statutesrules/idstat/Title49/T49CH6/SECT49-632/'
	},
	{
		state: 'Illinois',
		passed: 2007,
		ranking: 16,
		status: 'specific',
		distance: '3 feet + lane change when available',
		statute: '625 ILCS 5/11-703',
		summary:
			'Illinois requires a motor vehicle operator overtaking a bicycle or individual proceeding in the same direction to change into another available same-direction lane when practicable and lawful and leave a safe distance of not less than three feet until safely past, and permits passing a slow-moving bicycle in a no-passing zone when unobstructed and below the posted speed limit.',
		sourceLabel: 'Illinois Compiled Statutes 625 ILCS 5/11-703',
		sourceUrl: 'https://www.ilga.gov/Documents/legislation/ilcs/documents/062500050K11-703.htm'
	},
	{
		state: 'Indiana',
		passed: 2019,
		ranking: 24,
		status: 'specific',
		distance: '3 feet',
		statute: 'Indiana Code § 9-21-8-5',
		summary:
			'Indiana requires the operator of a vehicle overtaking a bicycle or electric bicycle to allow at least three feet of clearance between the vehicle and the bicycle and not return to the original lane of travel until safely clear, permitting passing in a no-passing zone when safe.',
		sourceLabel: 'Indiana Code § 9-21-8-5',
		sourceUrl: 'https://iga.in.gov/laws/2026/ic/titles/9#9-21-8-5'
	},
	{
		state: 'Iowa',
		passed: null,
		ranking: 25,
		status: 'no-specific-law',
		distance: 'Safe distance',
		statute: 'Iowa Code §§ 321.299, 321.281, 321.234',
		summary:
			'Iowa does not set a specific statewide footage minimum for overtaking cyclists; under Iowa Code § 321.299(1) (with § 321.234(2) extending Chapter 321 vehicle rights and duties to bicycle riders), an overtaking driver must pass to the left at a safe distance and not return to the right side of the roadway until safely clear, while § 321.281(1) prohibits steering a motor vehicle unreasonably close to or toward a person riding a bicycle on a highway or adjacent shoulder.',
		sourceLabel: 'Iowa Code § 321.299 (with §§ 321.281, 321.234)',
		sourceUrl: 'https://www.legis.iowa.gov/docs/code/321.299.pdf'
	},
	{
		state: 'Kansas',
		passed: 2011,
		ranking: 30,
		status: 'specific',
		distance: '3 feet',
		statute: 'Kansas Statutes § 8-1516',
		summary:
			'Kansas requires the driver of a vehicle overtaking a bicycle proceeding in the same direction to pass to the left at a distance of not less than three feet and not return to the right side of the roadway until safely clear, allowing passing a bicycle in a no-passing zone only when safe.',
		sourceLabel: 'Kansas Statutes § 8-1516',
		sourceUrl: 'https://ksrevisor.gov/statutes/chapters/ch08/008_015_0016.html'
	},
	{
		state: 'Kentucky',
		passed: 2018,
		ranking: 37,
		status: 'specific',
		distance: '3 feet + move left when available',
		statute: 'Kentucky Revised Statutes § 189.340(2)',
		summary:
			'Kentucky requires an overtaking vehicle to move to the immediate left lane when more than one same-direction lane is available and reasonably safe; on a single same-direction lane, the operator must pass to the left of a bicycle or electric low-speed scooter at a distance of not less than three feet (or use reasonable caution if space for three feet is unavailable), and may cross left of center or in a marked no-passing zone when unobstructed and safe.',
		sourceLabel: 'Kentucky Revised Statutes § 189.340',
		sourceUrl: 'https://apps.legislature.ky.gov/law/statutes/statute.aspx?id=55539'
	},
	{
		state: 'Louisiana',
		passed: 2009,
		ranking: 33,
		status: 'specific',
		distance: '3 feet',
		statute: 'Louisiana Revised Statutes § 32:76.1',
		summary:
			'Louisiana requires the operator of a motor vehicle overtaking and passing a bicycle proceeding in the same direction on the roadway to exercise due care and pass to the left at a safe distance of not less than three feet, maintaining clearance until safely past and allowing passing in a no-passing zone only when safe.',
		sourceLabel: 'Louisiana Revised Statutes § 32:76.1',
		sourceUrl: 'https://www.legis.la.gov/legis/Law.aspx?d=670621'
	},
	{
		state: 'Maine',
		passed: 2007,
		ranking: 26,
		status: 'specific',
		distance: '3 feet',
		statute: 'Maine Revised Statutes, Title 29-A, § 2070',
		summary:
			'Maine requires a motor vehicle operator passing a bicycle or roller skier proceeding in the same direction to exercise due care by leaving a distance of not less than three feet while passing, and allows crossing the centerline in a no-passing zone to pass when safe.',
		sourceLabel: 'Maine Revised Statutes, Title 29-A, § 2070',
		sourceUrl: 'https://legislature.maine.gov/statutes/29-A/title29-Asec2070.html'
	},
	{
		state: 'Maryland',
		passed: 2010,
		ranking: 14,
		status: 'specific',
		distance: '3 feet',
		statute: 'Maryland Transportation Code § 21-1209',
		summary:
			'Maryland requires the driver of a vehicle overtaking a bicycle, EPAMD, or motor scooter to pass safely at a distance of not less than three feet, unless the rider fails to ride to the right or in a required bike lane, the smaller clearance is caused solely by the rider failing to maintain a steady course, or the highway is not wide enough to lawfully pass at three feet.',
		sourceLabel: 'Maryland Transportation Code § 21-1209',
		sourceUrl: 'https://mgaleg.maryland.gov/mgawebsite/Laws/StatuteText?article=gtr&section=21-1209'
	},
	{
		state: 'Massachusetts',
		passed: 2022,
		ranking: 1,
		status: 'higher-standard',
		distance: '4 feet',
		statute: 'Massachusetts General Laws, Chapter 90, § 14; Chapter 89, § 2',
		summary:
			'Massachusetts requires a motor vehicle operator passing a vulnerable user — including a person riding a bicycle — to pass at a safe distance of not less than four feet and at a reasonable and proper speed (Ch. 90, § 14), and requires using all or part of an adjacent lane, crossing the centerline if necessary, when safe to do so and while adhering to the roadway speed limit if a safe distance cannot be maintained in the same lane (Ch. 89, § 2).',
		sourceLabel: 'Massachusetts General Laws, Chapter 90, § 14',
		sourceUrl: 'https://malegislature.gov/Laws/GeneralLaws/PartI/TitleXIV/Chapter90/Section14'
	},
	{
		state: 'Michigan',
		passed: 2018,
		ranking: 11,
		status: 'specific',
		distance: '3 feet',
		statute: 'Michigan Compiled Laws § 257.636',
		summary:
			'Michigan requires the driver of a motor vehicle overtaking a bicycle proceeding in the same direction to pass at a distance of at least three feet to the left of that bicycle — or, if impracticable to pass at three feet, at a safe distance to the left at a safe speed — and permits passing in a no-passing zone if safe.',
		sourceLabel: 'Michigan Compiled Laws § 257.636',
		sourceUrl: 'https://www.legislature.mi.gov/Laws/MCL?objectName=mcl-257-636'
	},
	{
		state: 'Minnesota',
		passed: 2004,
		ranking: 5,
		status: 'specific',
		distance: '3 feet',
		statute: 'Minnesota Statutes § 169.18, subd. 3(3)',
		summary:
			'Minnesota requires the operator of a motor vehicle overtaking a bicycle or individual proceeding in the same direction on the roadway to leave a safe distance, in no case less than three feet of clearance, when passing and to maintain clearance until safely past.',
		sourceLabel: 'Minnesota Statutes § 169.18',
		sourceUrl: 'https://www.revisor.mn.gov/statutes/cite/169.18'
	},
	{
		state: 'Mississippi',
		passed: 2010,
		ranking: 48,
		status: 'specific',
		distance: '3 feet',
		statute: 'Mississippi Code § 63-3-1309',
		summary:
			'Mississippi requires a motor vehicle operator overtaking a bicycle or cyclist proceeding in the same direction on a roadway to leave a safe distance of not less than three feet while passing and maintain clearance until safely past, allowing passing in a nonpassing zone only when safe and barring unsafe right turns in front of a cyclist.',
		sourceLabel: 'Mississippi Code § 63-3-1309 (2010 SB 3014)',
		sourceUrl: 'https://billstatus.ls.state.ms.us/documents/2010/html/SB/3000-3099/SB3014SG.htm'
	},
	{
		state: 'Missouri',
		passed: null,
		ranking: 45,
		status: 'no-specific-law',
		distance: 'Safe distance',
		statute: 'Missouri Revised Statutes § 304.678',
		summary:
			'Missouri does not establish a fixed statewide footage minimum; under Mo. Rev. Stat. § 304.678 (and companion model ordinance § 300.411), the operator of a motor vehicle overtaking a bicycle proceeding in the same direction on a roadway must leave a safe distance when passing and maintain clearance until safely past.',
		sourceLabel: 'Missouri Revised Statutes § 304.678',
		sourceUrl: 'https://revisor.mo.gov/main/OneSection.aspx?section=304.678'
	},
	{
		state: 'Montana',
		passed: null,
		ranking: 42,
		status: 'no-specific-law',
		distance: 'Safe distance',
		statute: 'Montana Code Annotated § 61-8-320',
		summary:
			'Montana does not set a fixed statewide footage minimum for passing cyclists; Mont. Code Ann. § 61-8-320 prohibits intentional interference with a person lawfully riding a bicycle and forbids overtaking and passing a person operating a bicycle unless the driver can do so safely without endangering the cyclist.',
		sourceLabel: 'Montana Code Annotated § 61-8-320',
		sourceUrl:
			'https://mca.legmt.gov/bills/mca/title_0610/chapter_0080/part_0030/section_0200/0610-0080-0030-0200.html'
	},
	{
		state: 'Nebraska',
		passed: 2012,
		ranking: 49,
		status: 'specific',
		distance: '3 feet',
		statute: 'Nebraska Revised Statutes § 60-6,133',
		summary:
			'Nebraska requires the driver of a vehicle overtaking a bicycle or electric personal assistive mobility device proceeding in the same direction to exercise due care, including leaving a safe distance of no less than three feet of clearance when applicable, and maintain clearance until safely past.',
		sourceLabel: 'Nebraska Revised Statutes § 60-6,133',
		sourceUrl: 'https://nebraskalegislature.gov/laws/statutes.php?statute=60-6,133'
	},
	{
		state: 'Nevada',
		passed: 2011,
		ranking: 34,
		status: 'specific',
		distance: '3 feet + move left when available',
		statute: 'Nevada Revised Statutes § 484B.270',
		summary:
			'Nevada requires a driver overtaking a bicycle, electric bicycle, or electric scooter to move to the immediate left lane if more than one same-direction lane is available and reasonably safe, or on a single same-direction lane to pass to the left at a safe distance of not less than three feet between any portion of the vehicle and the bicycle, electric bicycle, or electric scooter and not return right until safely clear.',
		sourceLabel: 'Nevada Revised Statutes § 484B.270',
		sourceUrl: 'https://www.leg.state.nv.us/NRS/NRS-484B.html#NRS484BSec270'
	},
	{
		state: 'New Hampshire',
		passed: 2008,
		ranking: 36,
		status: 'variable-standard',
		distance: '3 feet at 30 mph; +1 foot per 10 mph',
		statute: 'New Hampshire Revised Statutes § 265:143-a',
		summary:
			'New Hampshire requires every motor vehicle driver to exercise due care by leaving a reasonable and prudent distance when approaching a bicycle, presumed to be met if the driver leaves at least three feet when traveling 30 mph or less plus one additional foot of clearance for every 10 mph above 30 mph.',
		sourceLabel: 'New Hampshire Revised Statutes § 265:143-a',
		sourceUrl: 'https://gc.nh.gov/rsa/html/XXI/265/265-143-a.htm'
	},
	{
		state: 'New Jersey',
		passed: 2021,
		ranking: 16,
		status: 'higher-standard',
		distance: 'Lane change, 4 feet, or 25 mph',
		statute: 'New Jersey Statutes § 39:4-92.4',
		summary:
			'New Jersey establishes a three-tier rule when approaching a pedestrian, bicycle, low-speed electric bicycle, or low-speed electric scooter: change into a lane not adjacent to the rider when possible; if a lane change cannot be made, leave at least four feet of clearance until safely past; or, only if changing lanes and leaving four feet are impossible, prohibited, or unsafe, reduce speed to 25 mph (or a lower posted speed) and be prepared to stop.',
		sourceLabel: 'New Jersey Statutes § 39:4-92.4 (P.L. 2021, c. 194)',
		sourceUrl: 'https://pub.njleg.state.nj.us/Bills/2020/PL21/194_.HTM'
	},
	{
		state: 'New Mexico',
		passed: null,
		ranking: 44,
		status: 'no-specific-law',
		distance: 'Safe distance',
		statute: 'New Mexico Statutes §§ 66-7-310, 66-3-702',
		summary:
			'New Mexico has no cyclist-specific statewide passing-footage statute. Under N.M. Stat. Ann. § 66-7-310(A), the driver of a vehicle overtaking another vehicle proceeding in the same direction must pass to the left at a safe distance and not return to the right side of the roadway until safely clear; while § 66-1-4.19(B) excludes devices moved exclusively by human power from the general definition of “vehicle,” § 66-3-702 grants every person riding a bicycle upon a roadway all of the rights and subjects the rider to all of the duties applicable to the driver of a vehicle (except as to bicycle equipment, maintenance, and operation under §§ 66-3-701 through 66-3-707 and intersection operation under § 66-7-345).',
		sourceLabel: 'New Mexico Statutes § 66-7-310 (with § 66-3-702)',
		sourceUrl: 'https://nmonesource.com/nmos/nmsa/en/item/4422/index.do#!b/66-7-310'
	},
	{
		state: 'New York',
		passed: null,
		ranking: 13,
		status: 'no-specific-law',
		distance: 'Safe distance',
		statute: 'New York Vehicle and Traffic Law § 1122-a',
		summary:
			'New York does not set a specific statewide footage minimum; under N.Y. Vehicle and Traffic Law § 1122-a, the operator of a vehicle overtaking a bicycle proceeding on the same side of a roadway from behind must pass to the left of the bicycle at a safe distance until safely clear.',
		sourceLabel: 'New York Vehicle and Traffic Law § 1122-a',
		sourceUrl: 'https://www.nysenate.gov/legislation/laws/VAT/1122-A'
	},
	{
		state: 'North Carolina',
		passed: 1995,
		ranking: 18,
		status: 'limited-standard',
		distance: '2 feet (4 feet or full left lane in no-passing zones)',
		statute: 'North Carolina General Statutes §§ 20-149, 20-150(e)',
		summary:
			'North Carolina generally requires at least two feet of clearance when one vehicle overtakes another (§ 20-149(a)), while § 20-150(e) allows overtaking a slower-moving bicycle or moped in a marked no-passing zone only if the driver provides at least four feet of clearance or completely enters the left lane of the highway.',
		sourceLabel: 'North Carolina General Statutes § 20-149',
		sourceUrl:
			'https://www.ncleg.gov/EnactedLegislation/Statutes/HTML/BySection/Chapter_20/GS_20-149.html'
	},
	{
		state: 'North Dakota',
		passed: 2009,
		ranking: 38,
		status: 'specific',
		distance: '3 feet',
		statute: 'North Dakota Century Code § 39-10-11.1',
		summary:
			'Under N.D.C.C. § 39-10-11.1, the driver of a vehicle overtaking and passing a bicycle proceeding in the same direction on a roadway must leave a safe distance — defined as no less than three feet (0.91 meters) of clearance — when passing the bicycle and maintain clearance until safely past.',
		sourceLabel: 'North Dakota Century Code § 39-10-11.1',
		sourceUrl: 'https://ndlegis.gov/cencode/t39c10.pdf#nameddest=39-10-11p1'
	},
	{
		state: 'Ohio',
		passed: 2016,
		ranking: 17,
		status: 'specific',
		distance: '3 feet',
		statute: 'Ohio Revised Code § 4511.27',
		summary:
			'Ohio provides that when a motor vehicle overtakes and passes a bicycle or electric bicycle, three feet or greater is considered a safe passing distance, and imposes an additional fine under § 4511.991 when distracted driving contributes to the violation.',
		sourceLabel: 'Ohio Revised Code § 4511.27',
		sourceUrl: 'https://codes.ohio.gov/ohio-revised-code/section-4511.27'
	},
	{
		state: 'Oklahoma',
		passed: 2006,
		ranking: 47,
		status: 'specific',
		distance: '3 feet + move left when available',
		statute: 'Oklahoma Statutes Title 47, § 11-1208',
		summary:
			'Oklahoma requires an overtaking driver to move to the immediate left lane when more than one same-direction lane is available and reasonably safe, or on a single same-direction lane to pass at a safe distance of not less than three feet between any part of the motor vehicle and any part of the bicycle or its operator, permitting crossing left of center or in a no-passing zone when unobstructed and safe.',
		sourceLabel: 'Oklahoma Statutes Title 47, § 11-1208',
		sourceUrl: 'https://www.oklegislature.gov/OK_Statutes/CompleteTitles/os47.pdf#page=541'
	},
	{
		state: 'Oregon',
		passed: 2007,
		ranking: 2,
		status: 'variable-standard',
		distance: 'Fall clearance above 35 mph',
		statute: 'Oregon Revised Statutes § 811.065',
		summary:
			'When operating a motor vehicle at a speed greater than 35 mph, Oregon requires passing a bicycle at a safe distance sufficient to prevent contact with the rider if the rider were to fall into the driver’s lane of traffic; the rule does not apply at 35 mph or less, in a separate lane adjacent to a designated bicycle lane, or when passing on the right of a left-turning cyclist.',
		sourceLabel: 'Oregon Revised Statutes § 811.065',
		sourceUrl: 'https://www.oregonlegislature.gov/bills_laws/ors/ors811.html'
	},
	{
		state: 'Pennsylvania',
		passed: 2012,
		ranking: 11,
		status: 'higher-standard',
		distance: '4 feet',
		statute: 'Pennsylvania Consolidated Statutes Title 75, § 3303(a)(3)',
		summary:
			'Pennsylvania requires the driver of a motor vehicle overtaking a pedalcycle proceeding in the same direction to pass to the left of the pedalcycle within not less than four feet at a careful and prudent reduced speed.',
		sourceLabel: 'Pennsylvania Consolidated Statutes Title 75, § 3303',
		sourceUrl:
			'https://www.palegis.us/statutes/consolidated/view-statute?txtType=HTM&ttl=75&div=0&chpt=33&sctn=3&subsctn=0'
	},
	{
		state: 'Rhode Island',
		passed: 2010,
		ranking: 21,
		status: 'variable-standard',
		distance: 'Fall clearance above 15 mph',
		statute: 'Rhode Island General Laws § 31-15-18',
		summary:
			'When operating a motor vehicle at a speed greater than 15 mph, Rhode Island requires passing a bicycle at a safe distance sufficient to prevent contact with the rider if the rider were to fall into the driver’s lane of traffic; the rule does not apply at 15 mph or less, in a separate lane adjacent to a designated bicycle lane, or when passing on the right of a left-turning cyclist.',
		sourceLabel: 'Rhode Island General Laws § 31-15-18',
		sourceUrl: 'https://webserver.rilegislature.gov/Statutes/TITLE31/31-15/31-15-18.htm'
	},
	{
		state: 'South Carolina',
		passed: null,
		ranking: 43,
		status: 'no-specific-law',
		distance: 'Safe operating distance',
		statute: 'South Carolina Code § 56-5-3435',
		summary:
			'South Carolina does not set a fixed statewide footage minimum for overtaking cyclists; under S.C. Code § 56-5-3435, the driver of a motor vehicle must at all times maintain a safe operating distance between the motor vehicle and a bicycle.',
		sourceLabel: 'South Carolina Code § 56-5-3435',
		sourceUrl: 'https://www.scstatehouse.gov/code/t56c005.php'
	},
	{
		state: 'South Dakota',
		passed: 2015,
		ranking: 46,
		status: 'higher-standard',
		distance: '3 feet at 35 mph or less; 6 feet above 35 mph',
		statute: 'South Dakota Codified Laws § 32-26-26.1',
		summary:
			'South Dakota requires a motor vehicle driver overtaking a bicycle proceeding in the same direction to allow at least a three-foot separation when the posted speed limit is 35 mph or less and at least a six-foot separation when the posted speed limit is greater than 35 mph, measured from the right side of the vehicle including mirrors or projections, and allows partially crossing the highway centerline or lane dividing line when safe.',
		sourceLabel: 'South Dakota Codified Laws § 32-26-26.1',
		sourceUrl: 'https://sdlegislature.gov/Statutes/32-26-26.1'
	},
	{
		state: 'Tennessee',
		passed: 2007,
		ranking: 19,
		status: 'specific',
		distance: '3 feet',
		statute: 'Tennessee Code § 55-8-175(c)',
		summary:
			'Tennessee requires the operator of a motor vehicle overtaking and passing a bicycle proceeding in the same direction on a roadway to leave a safe distance between the motor vehicle and the bicycle of not less than three feet and maintain clearance until safely past.',
		sourceLabel: 'Tennessee Code § 55-8-175(c) (2007 Pub. Acts ch. 81)',
		sourceUrl: 'https://publications.tnsosfiles.com/acts/105/pub/pc0081.pdf'
	},
	{
		state: 'Texas',
		passed: null,
		ranking: 32,
		status: 'no-specific-law',
		distance: 'Safe operating distance',
		statute: 'Texas Transportation Code § 545.053',
		summary:
			'Texas does not establish a fixed statewide footage minimum specific to cyclists; Tex. Transp. Code § 545.053 requires passing to the left at a safe distance and returning to the right only when safely clear, while several Texas municipalities enforce local safe-passing ordinances.',
		sourceLabel: 'Texas Transportation Code § 545.053',
		sourceUrl: 'https://statutes.capitol.texas.gov/?tab=1&code=TN&chapter=TN.545&artSec=545.053'
	},
	{
		state: 'Utah',
		passed: 2006,
		ranking: 10,
		status: 'specific',
		distance: '3 feet',
		statute: 'Utah Code § 41-6a-706.5',
		summary:
			'Utah prohibits knowingly, intentionally, or recklessly operating a motor vehicle within three feet of a vulnerable user of a highway—defined in Utah Code § 41-6a-706.5 as a pedestrian (including a person engaged in work upon a highway or upon utilities facilities along a highway or providing emergency services within the right-of-way of a highway), a person riding an animal, or a person operating on a highway a farm tractor or implement of husbandry without an enclosed shell, skateboard, roller skates, in-line skates, bicycle, electric assisted bicycle, electric personal assistive mobility device, high power electric device, moped, motor assisted scooter, motorcycle, manual wheelchair, or golf cart.',
		sourceLabel: 'Utah Code § 41-6a-706.5',
		sourceUrl: 'https://le.utah.gov/xcode/Title41/Chapter6A/41-6a-S706.5.html'
	},
	{
		state: 'Vermont',
		passed: 2024,
		ranking: 23,
		status: 'higher-standard',
		distance: '4 feet',
		statute: '23 V.S.A. § 1033(b)',
		summary:
			'Under 23 V.S.A. § 1033(b) (as amended effective July 1, 2024 by Act 165), an operator of a motor vehicle approaching or passing a vulnerable user — including a bicyclist — must exercise due care, which includes reducing speed and increasing clearance to a distance of at least four feet to pass safely, and may cross the center of the highway as provided in § 1035.',
		sourceLabel: 'Vermont Statutes Title 23, § 1033',
		sourceUrl: 'https://legislature.vermont.gov/statutes/section/23/013/01033'
	},
	{
		state: 'Virginia',
		passed: 2014,
		ranking: 7,
		status: 'specific',
		distance: '3 feet + lane change when lane is too narrow',
		statute: 'Virginia Code § 46.2-839',
		summary:
			'Virginia requires any driver overtaking a bicycle, electric personal assistive mobility device, electric power-assisted bicycle, moped, animal, or animal-drawn vehicle proceeding in the same direction to pass at a reasonable speed at least three feet to the left, and to change lanes if the lane of travel is not wide enough to pass with at least three feet of clearance in the same lane.',
		sourceLabel: 'Virginia Code § 46.2-839',
		sourceUrl: 'https://law.lis.virginia.gov/vacode/title46.2/chapter8/section46.2-839/'
	},
	{
		state: 'Washington',
		passed: 2019,
		ranking: 3,
		status: 'specific',
		distance: '3 feet + full lane when needed',
		statute: 'Revised Code of Washington § 46.61.110(2)',
		summary:
			'When approaching a pedestrian, bicyclist, animal rider, or unenclosed farm tractor or implement of husbandry in the right lane, right shoulder, or bicycle lane, Washington requires moving completely into a left lane on multi-lane same-direction roadways, or on a single same-direction lane reducing speed and passing at a safe distance — where practicable of at least three feet — or moving completely into the opposing lane when room is insufficient and doing so is safe.',
		sourceLabel: 'Revised Code of Washington § 46.61.110',
		sourceUrl: 'https://app.leg.wa.gov/RCW/default.aspx?cite=46.61.110'
	},
	{
		state: 'West Virginia',
		passed: 2014,
		ranking: 28,
		status: 'specific',
		distance: '3 feet at a careful, reduced speed',
		statute: 'West Virginia Code § 17C-7-3(a)(2)',
		summary:
			'West Virginia requires the driver of a vehicle overtaking a bicycle proceeding in the same direction to pass to the left of the bicycle at a distance of not less than three feet at a careful and reduced speed, and not return to the right side of the roadway until safely clear.',
		sourceLabel: 'West Virginia Code § 17C-7-3',
		sourceUrl: 'https://code.wvlegislature.gov/17C-7-3/'
	},
	{
		state: 'Wisconsin',
		passed: 1973,
		ranking: 29,
		status: 'specific',
		distance: '3 feet',
		statute: 'Wisconsin Statutes § 346.075(1)',
		summary:
			'Wisconsin requires the operator of a motor vehicle overtaking a bicycle, electric scooter, or electric personal assistive mobility device proceeding in the same direction to exercise due care, leaving a safe distance — in no case less than three feet of clearance — when passing and maintaining clearance until safely past.',
		sourceLabel: 'Wisconsin Statutes § 346.075',
		sourceUrl: 'https://docs.legis.wisconsin.gov/statutes/statutes/346/ii/075'
	},
	{
		state: 'Wyoming',
		passed: 2015,
		ranking: 50,
		status: 'specific',
		distance: '3 feet',
		statute: 'Wyoming Statutes § 31-5-203(c)',
		summary:
			'Wyoming requires the driver of a motor vehicle overtaking and passing a lawfully operating bicycle or electric bicycle proceeding in the same direction to maintain, when space allows, at least a three-foot separation between the right side of the motor vehicle — including all mirrors and other projections — and the bicycle or electric bicycle.',
		sourceLabel: 'Wyoming Statutes § 31-5-203',
		sourceUrl: 'https://wyoleg.gov/statutes/compress/title31.pdf'
	}
];

/**
 * Extracts structured passing clearance values (in feet) from `law.distance`,
 * ignoring speed increments such as `+1 foot per 10 mph` in New Hampshire.
 *
 * @param {unknown} distance
 * @param {{ includeParenthetical?: boolean }} [options]
 * @returns {number[]}
 */
function extractPassingClearanceFeet(distance, { includeParenthetical = true } = {}) {
	const baseText = includeParenthetical
		? String(distance ?? '')
		: String(distance ?? '').replace(/\([^)]*\)/g, ' ');
	const withoutIncrements = baseText.replace(
		/\+\s*\d+\s*(?:feet|foot|ft)\b(?:\s+per\b[^;,]*)?/gi,
		' '
	);
	/** @type {number[]} */
	const values = [];
	for (const match of withoutIncrements.matchAll(/\b(\d+)\s*(?:feet|foot|ft)\b/gi)) {
		const parsed = Number.parseInt(match[1], 10);
		if (Number.isFinite(parsed) && parsed > 0 && !values.includes(parsed)) {
			values.push(parsed);
		}
	}
	return values;
}

export const THREE_FEET_LAWS = Object.freeze(
	RAW_THREE_FEET_LAWS.map((entry) =>
		Object.freeze({
			...entry,
			stateCode: normalizeUsStateCode(entry.state),
			slug: slugifyLawJurisdiction(entry.state),
			clearanceFeet: Object.freeze(extractPassingClearanceFeet(entry.distance)),
			primaryClearanceFeet: Object.freeze(
				extractPassingClearanceFeet(entry.distance, { includeParenthetical: false })
			)
		})
	)
);

export const THREE_FEET_LAW_STATUS_LABELS = Object.freeze({
	specific: 'Specific passing rule',
	'higher-standard': 'Higher or graduated standard',
	'variable-standard': 'Flexible standard',
	'limited-standard': 'Limited rule',
	'recommended-standard': 'Recommended standard',
	'no-specific-law': 'No specific statewide distance'
});

const DC_ALIASES = new Set([
	'dc',
	'd c',
	'washington dc',
	'washington d c',
	'district of columbia'
]);

const ENGLISH_TWO_LETTER_STOPWORDS = new Set([
	'in',
	'or',
	'me',
	'hi',
	'id',
	'la',
	'ma',
	'mo',
	'no',
	'oh',
	'ok',
	'pa',
	'so',
	'to',
	'up',
	'us',
	'we'
]);

/** @type {Record<string, string>} */
const NUMBER_WORD_TO_DIGITS = {
	one: '1',
	two: '2',
	three: '3',
	four: '4',
	five: '5',
	six: '6',
	seven: '7',
	eight: '8',
	nine: '9',
	ten: '10'
};

const GENERIC_LAW_TOPIC_TOKENS = new Set([
	'law',
	'laws',
	'safe',
	'passing',
	'bike',
	'bikes',
	'bicycle',
	'bicycles',
	'cyclist',
	'cyclists',
	'bicyclist',
	'bicyclists'
]);

/**
 * @param {string} rawNum
 */
function toDigitToken(rawNum) {
	const lower = rawNum.toLowerCase();
	return NUMBER_WORD_TO_DIGITS[lower] || lower;
}

function normalizeSearchPhrase(value) {
	return String(value ?? '')
		.trim()
		.toLowerCase()
		.replace(/\be-?bikes?\b/g, 'ebike')
		.replace(
			/\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s*\+\s*(?:feet|foot|ft)\b/g,
			(_, num) => `${toDigitToken(num)}ftplus`
		)
		.replace(
			/\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)[\s-]*(?:feet|foot|ft)(?:\+(?=\s|$|[.,/#!$%^&*;:{}=_`~()—–-])|\s+\+(?=\s*$))/g,
			(_, num) => `${toDigitToken(num)}ftplus`
		)
		.replace(
			/\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)[\s-]*(?:feet|foot|ft)\b/g,
			(_, num) => `${toDigitToken(num)}ft`
		)
		.replace(/['’]/g, ' ')
		.replace(/[.,/#!$%^&*;:{}=_`~()§+—–-]/g, ' ')
		.replace(/\b(\d+)ftplus\b/g, '$1ft+')
		.replace(/\b(?:feet|foot|ft)\b/g, 'ft')
		.replace(/\s+/g, ' ')
		.trim();
}

function isPostalCodeQuery(raw) {
	const trimmed = String(raw ?? '').trim();
	return /^(?:[a-z]{2}|[a-z]\.[a-z]\.?)$/i.test(trimmed);
}

/**
 * Resolves a 2-letter postal code, 5-digit US ZIP code, `City, ST` location,
 * URL slug, or full jurisdiction name to one of the 51 US jurisdictions in `laws`.
 *
 * @param {string | null | undefined} value
 * @param {readonly Record<string, any>[]} [laws]
 */
export function resolveLawJurisdiction(value, laws = THREE_FEET_LAWS) {
	const raw = String(value ?? '')
		.trim()
		.replace(/^#+/, '');
	if (!raw) return null;

	if (isPostalCodeQuery(raw)) {
		const code = raw.replace(/[^a-z]/gi, '').toUpperCase();
		return laws.find((law) => law.stateCode === code) || null;
	}

	const zipStateCode = resolveUsStateCodeFromZip(raw);
	if (zipStateCode) {
		return laws.find((law) => law.stateCode === zipStateCode) || null;
	}

	const cityStateMatch = raw.match(
		/^([a-z][a-z\s.'’-]*),\s*([a-z.\s]+?)(?:\s+(\d{5}(?:-\d{4})?))?$/i
	);
	if (cityStateMatch) {
		const statePart = cityStateMatch[2].trim();
		const trailingZip = cityStateMatch[3] || '';
		let candidateCode = '';
		if (isPostalCodeQuery(statePart)) {
			candidateCode = statePart.replace(/[^a-z]/gi, '').toUpperCase();
		} else if (DC_ALIASES.has(normalizeSearchPhrase(statePart))) {
			candidateCode = 'DC';
		} else {
			candidateCode = normalizeUsStateCode(statePart);
		}
		if (candidateCode) {
			if (trailingZip) {
				const trailingZipState = resolveUsStateCodeFromZip(trailingZip);
				if (!trailingZipState || trailingZipState !== candidateCode) {
					return null;
				}
			}
			return laws.find((law) => law.stateCode === candidateCode) || null;
		}
	}

	const normalizedPhrase = normalizeSearchPhrase(raw);
	if (DC_ALIASES.has(normalizedPhrase)) {
		return laws.find((law) => law.stateCode === 'DC') || null;
	}

	const asSlug = slugifyLawJurisdiction(raw);
	const bySlug = laws.find((law) => (law.slug || slugifyLawJurisdiction(law.state)) === asSlug);
	if (bySlug) return bySlug;

	const code = normalizeUsStateCode(raw);
	if (code) {
		return laws.find((law) => law.stateCode === code) || null;
	}

	return null;
}

/**
 * Normalizes the status filter value for law directories.
 *
 * @param {string | null | undefined} value
 * @returns {'all' | 'rule' | 'higher-standard' | 'no-specific-law'}
 */
export function normalizeLawDirectoryFilter(value) {
	const normalized = String(value ?? '')
		.trim()
		.toLowerCase();
	if (normalized === 'higher-standard' || normalized === '4ft+') {
		return 'higher-standard';
	}
	if (normalized === 'rule' || normalized === 'no-specific-law') {
		return normalized;
	}
	return 'all';
}

function buildNumberWordVariants(text) {
	const lower = String(text ?? '').toLowerCase();
	/** @type {string[]} */
	const extras = [];
	if (/\b2\b/.test(lower) || /\btwo\b/.test(lower)) extras.push('2 two');
	if (/\b3\b/.test(lower) || /\bthree\b/.test(lower)) extras.push('3 three');
	if (/\b4\b/.test(lower) || /\bfour\b/.test(lower)) extras.push('4 four');
	if (/\b5\b/.test(lower) || /\bfive\b/.test(lower)) extras.push('5 five');
	if (/\b6\b/.test(lower) || /\bsix\b/.test(lower)) extras.push('6 six');
	return extras.join(' ');
}

function buildVehicleVariants(summary) {
	const text = String(summary ?? '');
	if (
		/\belectric(?:\s+(?:power[\s-]*)?assisted)?\s+bicycles?\b/i.test(text) ||
		/\be-?bikes?\b/i.test(text)
	) {
		return 'ebike';
	}
	return '';
}

/**
 * Filters and ranks the 51 US jurisdictions by status, 2-letter postal code,
 * 5-digit ZIP, `City, ST`, state name, passing distance, statute citation, and summary keywords.
 *
 * @param {readonly Record<string, any>[]} [laws]
 * @param {{ query?: string, filter?: string }} [options]
 */
export function filterAndRankThreeFeetLaws(
	laws = THREE_FEET_LAWS,
	{ query = '', filter = 'all' } = {}
) {
	const normalizedFilter = normalizeLawDirectoryFilter(filter);
	const statusFiltered = laws.filter((law) => {
		if (normalizedFilter === 'rule') return law.status !== 'no-specific-law';
		if (normalizedFilter === 'higher-standard') return law.status === 'higher-standard';
		if (normalizedFilter === 'no-specific-law') return law.status === 'no-specific-law';
		return true;
	});

	const rawQuery = String(query ?? '').trim();
	if (!rawQuery) {
		return [...statusFiltered];
	}

	if (isPostalCodeQuery(rawQuery)) {
		const code = rawQuery.replace(/[^a-z]/gi, '').toUpperCase();
		const exact = statusFiltered.find((law) => law.stateCode === code);
		return exact ? [exact] : [];
	}

	const queryLower = rawQuery.toLowerCase();
	const queryPhrase = normalizeSearchPhrase(rawQuery);
	if (!queryPhrase) {
		return [...statusFiltered];
	}

	if (DC_ALIASES.has(queryPhrase)) {
		const dc = statusFiltered.find((law) => law.stateCode === 'DC');
		return dc ? [dc] : [];
	}

	const rawTokens = rawQuery.split(/[\s,]+/).filter(Boolean);
	const queryTokens = queryPhrase.split(' ').filter(Boolean);
	const specificTokens = queryTokens.filter((token) => !GENERIC_LAW_TOPIC_TOKENS.has(token));
	const activeTokens = specificTokens.length > 0 ? specificTokens : queryTokens;
	const activePhrase = activeTokens.join(' ');

	const specificRawQuery =
		specificTokens.length > 0 && specificTokens.length < queryTokens.length
			? rawQuery
					.replace(/\b(?:laws?|safe|passing|bikes?|bicycles?|bicyclists?|cyclists?)\b/gi, ' ')
					.replace(/^[\s,;-]+|[\s,;-]+$/g, '')
					.replace(/\s+/g, ' ')
					.trim()
			: '';

	if (specificRawQuery && isPostalCodeQuery(specificRawQuery)) {
		const code = specificRawQuery.replace(/[^a-z]/gi, '').toUpperCase();
		if (laws.some((law) => law.stateCode === code)) {
			const exact = statusFiltered.find((law) => law.stateCode === code);
			return exact ? [exact] : [];
		}
	}

	if (DC_ALIASES.has(activePhrase)) {
		const dc = statusFiltered.find((law) => law.stateCode === 'DC');
		return dc ? [dc] : [];
	}

	/** @type {Array<{ feet: number, atLeast: boolean }>} */
	const bufferTokens = [];
	/** @type {string[]} */
	const keywordTokens = [];
	for (const token of activeTokens) {
		const bufferMatch = token.match(/^(\d+)ft(\+)?$/);
		if (bufferMatch) {
			bufferTokens.push({
				feet: Number.parseInt(bufferMatch[1], 10),
				atLeast: Boolean(bufferMatch[2])
			});
		} else {
			keywordTokens.push(token);
		}
	}

	const exactJurisdiction =
		resolveLawJurisdiction(rawQuery, statusFiltered) ||
		(specificRawQuery ? resolveLawJurisdiction(specificRawQuery, statusFiltered) : null);

	/** @type {{ law: Record<string, any>, score: number }[]} */
	const scored = [];

	for (const law of statusFiltered) {
		const stateLower = String(law.state || '').toLowerCase();
		const statePhrase = normalizeSearchPhrase(law.state);
		const stateWords = statePhrase.split(' ').filter(Boolean);
		const stateCode = String(law.stateCode || normalizeUsStateCode(law.state));
		const stateCodeLower = stateCode.toLowerCase();
		const slug = String(law.slug || slugifyLawJurisdiction(law.state));
		const distanceLower = String(law.distance || '').toLowerCase();
		const statuteLower = String(law.statute || '').toLowerCase();
		const sourceLabelLower = String(law.sourceLabel || '').toLowerCase();
		const statusLabelLower = String(THREE_FEET_LAW_STATUS_LABELS[law.status] || '').toLowerCase();
		const summaryLower = String(law.summary || '').toLowerCase();
		const passedStr = law.passed ? String(law.passed) : '';
		const dcExtra = stateCode === 'DC' ? 'washington dc d c district of columbia' : '';
		const clearanceFeet = Array.isArray(law.clearanceFeet)
			? law.clearanceFeet
			: extractPassingClearanceFeet(law.distance);
		const primaryClearanceFeet = Array.isArray(law.primaryClearanceFeet)
			? law.primaryClearanceFeet
			: extractPassingClearanceFeet(law.distance, { includeParenthetical: false });
		const numberExtras = buildNumberWordVariants(law.summary);
		const vehicleExtras = buildVehicleVariants(law.summary);
		const clearanceUnitExtra = clearanceFeet.length > 0 ? 'ft' : '';

		const normalizedHaystack = normalizeSearchPhrase(
			[
				stateLower,
				slug.replace(/-/g, ' '),
				distanceLower,
				statuteLower,
				sourceLabelLower,
				statusLabelLower,
				summaryLower,
				passedStr,
				dcExtra,
				numberExtras,
				vehicleExtras,
				clearanceUnitExtra
			].join(' ')
		);
		const haystackWords = new Set(normalizedHaystack.split(' ').filter(Boolean));

		const matchesBuffers = bufferTokens.every(({ feet, atLeast }) =>
			atLeast ? primaryClearanceFeet.some((value) => value >= feet) : clearanceFeet.includes(feet)
		);
		const matchesKeywords = keywordTokens.every((token) => {
			if (token === stateCodeLower) return true;
			return haystackWords.has(token);
		});
		const matchesStructuredTokens =
			(bufferTokens.length > 0 || keywordTokens.length > 0) && matchesBuffers && matchesKeywords;
		const matchesStateSubstring =
			bufferTokens.length === 0 && activePhrase.length >= 3 && statePhrase.includes(activePhrase);

		if (!matchesStructuredTokens && !matchesStateSubstring && exactJurisdiction !== law) {
			continue;
		}

		let score = 0;

		if (stateCodeLower === queryPhrase || stateCodeLower === activePhrase) {
			score = 1000;
		} else if (
			exactJurisdiction === law ||
			statePhrase === queryPhrase ||
			statePhrase === activePhrase ||
			slug === rawQuery.toLowerCase()
		) {
			score = 950;
		} else if (
			stateLower.startsWith(queryLower) ||
			statePhrase.startsWith(queryPhrase) ||
			statePhrase.startsWith(activePhrase)
		) {
			score = 850;
		} else if (
			stateWords.some((word) => word.startsWith(queryPhrase) || word.startsWith(activePhrase))
		) {
			score = 800;
		} else if (
			stateLower.includes(queryLower) ||
			statePhrase.includes(queryPhrase) ||
			matchesStateSubstring
		) {
			score = 700;
		}

		if (score < 600) {
			const mentionsFullState =
				statePhrase.length > 0 && new RegExp(`\\b${statePhrase}\\b`, 'i').test(queryPhrase);
			const mentionsPostalCode = rawTokens.some((rawToken) => {
				const cleaned = rawToken.replace(/[^a-zA-Z]/g, '');
				if (cleaned.toUpperCase() !== stateCode) return false;
				if (cleaned === stateCode) return true;
				return !ENGLISH_TWO_LETTER_STOPWORDS.has(cleaned.toLowerCase());
			});
			if (mentionsFullState || mentionsPostalCode) {
				score = Math.max(score, 650);
			}
		}

		if (bufferTokens.length > 0 && matchesBuffers) {
			const matchesPrimaryClearance = bufferTokens.every(({ feet, atLeast }) =>
				atLeast
					? primaryClearanceFeet.some((value) => value >= feet)
					: primaryClearanceFeet.includes(feet)
			);
			score = Math.max(score, matchesPrimaryClearance ? 440 : 420);
		} else if (
			distanceLower.includes(queryLower) ||
			normalizeSearchPhrase(distanceLower).includes(activePhrase)
		) {
			score = Math.max(score, 420);
		} else if (
			statuteLower.includes(queryLower) ||
			sourceLabelLower.includes(queryLower) ||
			normalizeSearchPhrase(statuteLower).includes(activePhrase)
		) {
			score = Math.max(score, 340);
		} else if (passedStr && (passedStr === queryPhrase || passedStr === activePhrase)) {
			score = Math.max(score, 300);
		} else if (
			statusLabelLower.includes(queryLower) ||
			normalizeSearchPhrase(statusLabelLower).includes(activePhrase)
		) {
			score = Math.max(score, 220);
		} else {
			score = Math.max(score, normalizedHaystack.includes(activePhrase) ? 140 : 100);
		}

		scored.push({ law, score });
	}

	scored.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		return String(a.law.state).localeCompare(String(b.law.state));
	});

	return scored.map((entry) => entry.law);
}

/**
 * Parses `?state=`, `?q=`, `?filter=`, and `#<state-slug>` URL state for law directories.
 *
 * @param {{ get(name: string): string | null } | URLSearchParams | string | null | undefined} searchParamsInput
 * @param {string | null | undefined} [hash]
 * @param {readonly Record<string, any>[]} [laws]
 */
export function parseLawDirectoryUrlState(searchParamsInput, hash = '', laws = THREE_FEET_LAWS) {
	const params =
		searchParamsInput && typeof searchParamsInput === 'object' && 'get' in searchParamsInput
			? searchParamsInput
			: new URLSearchParams(String(searchParamsInput ?? ''));

	const filter = normalizeLawDirectoryFilter(params.get('filter'));
	const rawState = String(params.get('state') ?? '').trim();
	const rawQuery = String(params.get('q') ?? '').trim();
	const rawHash = String(hash ?? '')
		.trim()
		.replace(/^#+/, '');

	const stateJurisdiction = rawState ? resolveLawJurisdiction(rawState, laws) : null;
	const hashJurisdiction = rawHash ? resolveLawJurisdiction(rawHash, laws) : null;

	const query = rawQuery || (stateJurisdiction ? stateJurisdiction.stateCode : rawState);
	const filtered = filterAndRankThreeFeetLaws(laws, { query, filter });
	const singleMatch = query && filtered.length === 1 ? filtered[0] : null;
	const targetJurisdiction = hashJurisdiction || stateJurisdiction || singleMatch || null;

	return {
		query,
		filter,
		stateCode: stateJurisdiction?.stateCode || '',
		expandedSlug: targetJurisdiction?.slug || '',
		scrollTargetSlug: (hashJurisdiction || stateJurisdiction)?.slug || ''
	};
}

/**
 * Builds an updated URL reflecting the active law directory query, status filter,
 * and open state entry (`?state=`, `?q=`, `?filter=`, `#<state-slug>`).
 *
 * @param {URL | string} urlInput
 * @param {{ query?: string, filter?: string, expandedSlug?: string }} [state]
 * @param {readonly Record<string, any>[]} [laws]
 */
export function applyLawDirectoryUrlState(
	urlInput,
	{ query = '', filter = 'all', expandedSlug = '' } = {},
	laws = THREE_FEET_LAWS
) {
	const nextUrl =
		urlInput instanceof URL
			? new URL(urlInput.toString())
			: new URL(String(urlInput), 'https://3fp.org');
	const trimmedQuery = String(query ?? '').trim();
	const normalizedFilter = normalizeLawDirectoryFilter(filter);

	if (normalizedFilter === 'all') {
		nextUrl.searchParams.delete('filter');
	} else {
		nextUrl.searchParams.set('filter', normalizedFilter);
	}

	const filtered = filterAndRankThreeFeetLaws(laws, {
		query: trimmedQuery,
		filter: normalizedFilter
	});
	const resolvedQueryJurisdiction = trimmedQuery
		? resolveLawJurisdiction(trimmedQuery, filtered)
		: null;
	const isolatedJurisdiction =
		resolvedQueryJurisdiction && filtered.length === 1 ? resolvedQueryJurisdiction : null;

	if (isolatedJurisdiction) {
		nextUrl.searchParams.set('state', isolatedJurisdiction.stateCode);
		nextUrl.searchParams.delete('q');
		nextUrl.hash = isolatedJurisdiction.slug;
		return nextUrl;
	}

	nextUrl.searchParams.delete('state');
	if (trimmedQuery) {
		nextUrl.searchParams.set('q', trimmedQuery);
	} else {
		nextUrl.searchParams.delete('q');
	}

	const validExpanded = expandedSlug
		? filtered.find((law) => law.slug === expandedSlug) || null
		: null;
	nextUrl.hash = validExpanded ? validExpanded.slug : '';

	return nextUrl;
}
