import { haversineKm, pointInPolygon, type Point } from '@tax/shared';

/**
 * Los municipios vecinos donde también se recoge (aprobado el 10/12/2026):
 * Nobsa y Firavitoba. Nazareth es un centro poblado de Nobsa, así que queda
 * cubierto con el límite de Nobsa; su propio contorno sirve para decir que un
 * punto es «de Nazareth» y, más adelante, para su cola de turnos.
 *
 * Fuente oficial: DANE, Marco Geoestadístico Nacional 2025 (geoportal.dane.gov.co,
 * capas «Municipio» y «Zona_Urbana», bajadas el 11/12/2026). Los límites de
 * municipio van simplificados a 15 m y los de los cascos a 5 m; polígonos en
 * [lng, lat], como `limite-municipal.ts`.
 *
 * Desde el 15/12/2026 también se recoge en Tibasosa, Corrales y Monguí
 * (`municipioAtendidoDe`). En los demás (Duitama, Iza, Gámeza…) no, pero sus
 * direcciones se reconocen y se ubican allá.
 */
const NOBSA: [number, number][] = [
  [-72.98648, 5.78594], [-72.98587, 5.78466], [-72.9857, 5.78305], [-72.98523, 5.78275], [-72.98329, 5.78246],
  [-72.98142, 5.78049], [-72.98048, 5.77877], [-72.97936, 5.77755], [-72.97908, 5.77667], [-72.97867, 5.77657],
  [-72.97767, 5.77687], [-72.97688, 5.77663], [-72.97618, 5.77598], [-72.97574, 5.77517], [-72.97566, 5.77416],
  [-72.97511, 5.77301], [-72.97491, 5.77174], [-72.97387, 5.77074], [-72.97411, 5.76948], [-72.97361, 5.76886],
  [-72.97247, 5.76823], [-72.97229, 5.76787], [-72.97273, 5.76637], [-72.9722, 5.7654], [-72.97216, 5.76471],
  [-72.97159, 5.76308], [-72.97243, 5.76245], [-72.97265, 5.76192], [-72.97113, 5.75912], [-72.97138, 5.75605],
  [-72.9703, 5.75546], [-72.96953, 5.75383], [-72.9679, 5.75408], [-72.9669, 5.75453], [-72.9667, 5.75433],
  [-72.96658, 5.75286], [-72.96609, 5.75267], [-72.96445, 5.75293], [-72.96402, 5.75244], [-72.96368, 5.75096],
  [-72.96326, 5.75025], [-72.9619, 5.7499], [-72.96092, 5.75041], [-72.96046, 5.75023], [-72.95836, 5.74773],
  [-72.95795, 5.74657], [-72.95835, 5.74592], [-72.95957, 5.74488], [-72.95915, 5.74416], [-72.95871, 5.74407],
  [-72.95725, 5.7443], [-72.95653, 5.74531], [-72.95465, 5.74457], [-72.95443, 5.74501], [-72.95458, 5.74578],
  [-72.95445, 5.74604], [-72.95322, 5.74629], [-72.95189, 5.74621], [-72.95153, 5.74639], [-72.95165, 5.74689],
  [-72.95238, 5.74768], [-72.95225, 5.74793], [-72.95062, 5.74809], [-72.94975, 5.74782], [-72.94841, 5.7462],
  [-72.94776, 5.74597], [-72.94736, 5.74604], [-72.94697, 5.74668], [-72.94753, 5.74845], [-72.94719, 5.74873],
  [-72.94643, 5.7488], [-72.94517, 5.74638], [-72.94455, 5.74614], [-72.94456, 5.74686], [-72.94479, 5.74676],
  [-72.94529, 5.74717], [-72.94527, 5.74758], [-72.94455, 5.74696], [-72.94352, 5.74799], [-72.94185, 5.74886],
  [-72.9406, 5.75016], [-72.93957, 5.75076], [-72.93802, 5.75105], [-72.93716, 5.75078], [-72.93551, 5.75082],
  [-72.93445, 5.75214], [-72.93322, 5.75078], [-72.93215, 5.75146], [-72.93142, 5.74996], [-72.93117, 5.75008],
  [-72.93236, 5.75268], [-72.93353, 5.75408], [-72.93243, 5.75491], [-72.9318, 5.75429], [-72.93122, 5.75446],
  [-72.92988, 5.75592], [-72.92962, 5.75708], [-72.92872, 5.75709], [-72.92842, 5.75745], [-72.92835, 5.75884],
  [-72.92806, 5.75926], [-72.92778, 5.75908], [-72.92741, 5.758], [-72.92707, 5.75774], [-72.92606, 5.75778],
  [-72.92522, 5.75908], [-72.92492, 5.75923], [-72.92403, 5.75771], [-72.92318, 5.7576], [-72.92246, 5.75896],
  [-72.92206, 5.75927], [-72.92117, 5.75834], [-72.92038, 5.75845], [-72.91214, 5.75748], [-72.90273, 5.76131],
  [-72.89974, 5.76197], [-72.90003, 5.76029], [-72.89893, 5.76005], [-72.89914, 5.76082], [-72.89819, 5.76127],
  [-72.89731, 5.75992], [-72.89821, 5.75927], [-72.89757, 5.75859], [-72.89783, 5.75845], [-72.89774, 5.75823],
  [-72.89683, 5.75836], [-72.89559, 5.75817], [-72.89513, 5.75856], [-72.89533, 5.7597], [-72.89383, 5.76028],
  [-72.89403, 5.76147], [-72.89349, 5.76249], [-72.89292, 5.76298], [-72.89117, 5.76361], [-72.89044, 5.76351],
  [-72.88975, 5.76302], [-72.88853, 5.76354], [-72.88691, 5.76265], [-72.8863, 5.76258], [-72.88544, 5.76288],
  [-72.88448, 5.76371], [-72.88411, 5.76374], [-72.88274, 5.76553], [-72.8835, 5.76755], [-72.88317, 5.76783],
  [-72.88259, 5.76781], [-72.88206, 5.76745], [-72.88251, 5.768], [-72.88246, 5.76828], [-72.88168, 5.76823],
  [-72.88149, 5.76847], [-72.88155, 5.7687], [-72.88327, 5.7695], [-72.88257, 5.77009], [-72.88103, 5.77078],
  [-72.87885, 5.77115], [-72.87635, 5.77082], [-72.87521, 5.77043], [-72.87372, 5.77273], [-72.87319, 5.77248],
  [-72.87267, 5.77337], [-72.87689, 5.77587], [-72.87566, 5.77631], [-72.87396, 5.77546], [-72.87442, 5.77723],
  [-72.87642, 5.78146], [-72.87776, 5.78549], [-72.87808, 5.78836], [-72.87676, 5.79385], [-72.87883, 5.79521],
  [-72.88119, 5.79572], [-72.88249, 5.79515], [-72.88398, 5.79416], [-72.88487, 5.79399], [-72.88575, 5.79421],
  [-72.88635, 5.79376], [-72.88812, 5.79438], [-72.89042, 5.7959], [-72.89226, 5.79655], [-72.89374, 5.79626],
  [-72.89623, 5.79528], [-72.89668, 5.79535], [-72.89722, 5.7962], [-72.90039, 5.79919], [-72.90181, 5.80101],
  [-72.90297, 5.80148], [-72.90552, 5.80144], [-72.90754, 5.80086], [-72.91284, 5.79767], [-72.91482, 5.79921],
  [-72.91742, 5.80031], [-72.92042, 5.80008], [-72.92684, 5.80102], [-72.92822, 5.80048], [-72.93139, 5.79972],
  [-72.93341, 5.79885], [-72.93552, 5.79931], [-72.93663, 5.79997], [-72.93737, 5.80099], [-72.938, 5.80315],
  [-72.93869, 5.80377], [-72.93977, 5.80411], [-72.94231, 5.80407], [-72.94298, 5.80423], [-72.94357, 5.8052],
  [-72.94325, 5.80659], [-72.94557, 5.8075], [-72.94835, 5.80767], [-72.9501, 5.80842], [-72.95419, 5.8079],
  [-72.95563, 5.80659], [-72.95703, 5.80639], [-72.9611, 5.80428], [-72.96431, 5.80369], [-72.96525, 5.80276],
  [-72.96719, 5.80188], [-72.969, 5.80189], [-72.97058, 5.8027], [-72.97452, 5.80331], [-72.9752, 5.80319],
  [-72.97656, 5.80177], [-72.97758, 5.80151], [-72.98006, 5.80145], [-72.9824, 5.80056], [-72.97889, 5.78836],
  [-72.98578, 5.78619], [-72.98621, 5.78668],
];

const FIRAVITOBA: [number, number][] = [
  [-72.94696, 5.71404], [-72.94747, 5.7145], [-72.94876, 5.71388], [-72.94949, 5.71428], [-72.95051, 5.71409],
  [-72.9515, 5.71439], [-72.95286, 5.71426], [-72.96104, 5.71123], [-72.96247, 5.71037], [-72.96455, 5.70863],
  [-72.96489, 5.70875], [-72.96663, 5.71138], [-72.97028, 5.7158], [-72.9726, 5.72055], [-72.97635, 5.71996],
  [-72.9779, 5.71952], [-72.98084, 5.71919], [-72.98306, 5.72024], [-72.98588, 5.72047], [-72.98694, 5.72117],
  [-72.99028, 5.72103], [-72.99208, 5.72061], [-72.99406, 5.72047], [-72.99404, 5.72019], [-72.99593, 5.72079],
  [-72.99607, 5.72113], [-72.99837, 5.72282], [-73.0001, 5.72132], [-73.00455, 5.72021], [-73.00553, 5.71979],
  [-73.00907, 5.71963], [-73.00959, 5.72012], [-73.01126, 5.72008], [-73.0155, 5.7209], [-73.0171, 5.72145],
  [-73.02011, 5.72179], [-73.02425, 5.72445], [-73.0281, 5.72163], [-73.02987, 5.72061], [-73.03168, 5.71774],
  [-73.03224, 5.7163], [-73.03243, 5.71511], [-73.0337, 5.71427], [-73.03548, 5.71366], [-73.03607, 5.71218],
  [-73.03684, 5.71148], [-73.03787, 5.71003], [-73.03814, 5.70915], [-73.03858, 5.70839], [-73.03739, 5.70692],
  [-73.03768, 5.70645], [-73.0381, 5.70344], [-73.03895, 5.70122], [-73.0404, 5.69953], [-73.04189, 5.69838],
  [-73.04428, 5.69571], [-73.04778, 5.69318], [-73.05136, 5.69154], [-73.05465, 5.68905], [-73.05905, 5.68719],
  [-73.06082, 5.68594], [-73.06385, 5.68446], [-73.06891, 5.68245], [-73.07338, 5.67919], [-73.07545, 5.67839],
  [-73.07722, 5.67659], [-73.07772, 5.67458], [-73.07845, 5.67307], [-73.08166, 5.67315], [-73.08345, 5.6715],
  [-73.08604, 5.66972], [-73.08725, 5.66937], [-73.09308, 5.66629], [-73.09473, 5.66438], [-73.09884, 5.66173],
  [-73.09934, 5.66126], [-73.09972, 5.66031], [-73.10129, 5.65918], [-73.10196, 5.65888], [-73.10246, 5.65913],
  [-73.10254, 5.65874], [-73.10351, 5.65836], [-73.10375, 5.65782], [-73.10413, 5.6576], [-73.10392, 5.6567],
  [-73.10411, 5.65616], [-73.10311, 5.65536], [-73.10306, 5.65505], [-73.10345, 5.6547], [-73.10273, 5.65385],
  [-73.10171, 5.65366], [-73.10075, 5.65288], [-73.10062, 5.65174], [-73.09884, 5.65065], [-73.09789, 5.64936],
  [-73.09716, 5.64945], [-73.09682, 5.64927], [-73.09637, 5.64787], [-73.09546, 5.64751], [-73.09257, 5.64715],
  [-73.09134, 5.64628], [-73.09066, 5.64537], [-73.0898, 5.64496], [-73.0894, 5.6445], [-73.08859, 5.64411],
  [-73.08788, 5.64404], [-73.08661, 5.64307], [-73.08463, 5.64066], [-73.08419, 5.6393], [-73.0827, 5.63705],
  [-73.0826, 5.63624], [-73.08171, 5.63466], [-73.08182, 5.63378], [-73.08096, 5.63237], [-73.08005, 5.63004],
  [-73.07879, 5.62945], [-73.07736, 5.62915], [-73.07605, 5.62845], [-73.07329, 5.63362], [-73.07117, 5.63689],
  [-73.07031, 5.63885], [-73.06829, 5.64135], [-73.06614, 5.64292], [-73.065, 5.64445], [-73.06331, 5.64556],
  [-73.06323, 5.6449], [-73.06261, 5.64425], [-73.06238, 5.6436], [-73.06248, 5.64279], [-73.06216, 5.64234],
  [-73.06243, 5.64176], [-73.06237, 5.64094], [-73.05957, 5.63914], [-73.05927, 5.63784], [-73.05879, 5.63722],
  [-73.05865, 5.63632], [-73.05727, 5.63555], [-73.05719, 5.63527], [-73.05749, 5.63483], [-73.05574, 5.6318],
  [-73.05506, 5.63174], [-73.0535, 5.63236], [-73.05281, 5.63185], [-73.05151, 5.63159], [-73.04986, 5.63061],
  [-73.04915, 5.63107], [-73.04855, 5.63093], [-73.04697, 5.63124], [-73.04552, 5.63197], [-73.04158, 5.63182],
  [-73.04015, 5.63145], [-73.03967, 5.63073], [-73.03914, 5.63045], [-73.03798, 5.63057], [-73.03691, 5.63041],
  [-73.03572, 5.62942], [-73.03324, 5.62879], [-73.03217, 5.62805], [-73.03125, 5.6269], [-73.02944, 5.6271],
  [-73.02799, 5.6275], [-73.02696, 5.62828], [-73.02165, 5.63456], [-73.01759, 5.63878], [-73.01296, 5.64233],
  [-73.01131, 5.64296], [-73.00895, 5.64342], [-73.00769, 5.64325], [-73.00512, 5.64183], [-73.0039, 5.6396],
  [-73.00436, 5.63403], [-73.00499, 5.63208], [-73.00593, 5.63137], [-73.00465, 5.63066], [-73.0015, 5.63028],
  [-72.99848, 5.62954], [-72.99805, 5.62993], [-72.99796, 5.63159], [-72.99714, 5.63368], [-72.99885, 5.63558],
  [-72.99722, 5.63698], [-72.99577, 5.63589], [-72.99413, 5.63514], [-72.99337, 5.63403], [-72.99092, 5.63737],
  [-72.99019, 5.63792], [-72.99001, 5.63996], [-72.99056, 5.64043], [-72.99011, 5.64069], [-72.99007, 5.64092],
  [-72.99135, 5.64208], [-72.98925, 5.64386], [-72.98779, 5.64259], [-72.98744, 5.64166], [-72.98628, 5.64154],
  [-72.98213, 5.63971], [-72.98148, 5.63993], [-72.98055, 5.6397], [-72.97925, 5.63987], [-72.97772, 5.64042],
  [-72.97712, 5.64105], [-72.97641, 5.64252], [-72.97504, 5.64402], [-72.97045, 5.64551], [-72.96961, 5.6464],
  [-72.96707, 5.64411], [-72.96573, 5.64707], [-72.96346, 5.64909], [-72.96338, 5.6493], [-72.96409, 5.64993],
  [-72.96417, 5.65043], [-72.96496, 5.65076], [-72.96617, 5.65239], [-72.96716, 5.65325], [-72.96716, 5.65387],
  [-72.96751, 5.65423], [-72.96728, 5.65627], [-72.96764, 5.65887], [-72.96844, 5.65966], [-72.96949, 5.6621],
  [-72.97045, 5.66381], [-72.97112, 5.66457], [-72.96815, 5.66824], [-72.96597, 5.67186], [-72.96505, 5.67443],
  [-72.96425, 5.67759], [-72.96444, 5.67946], [-72.96394, 5.68105], [-72.96065, 5.68774], [-72.95913, 5.68916],
  [-72.95777, 5.69288], [-72.95883, 5.69348], [-72.95569, 5.69799],
];

const CASCO_DE_NAZARETH: [number, number][] = [
  [-72.89168, 5.76513], [-72.89477, 5.77265], [-72.89492, 5.77262], [-72.8951, 5.77242], [-72.89589, 5.77113],
  [-72.89635, 5.77071], [-72.89905, 5.76856], [-72.90085, 5.76746], [-72.90037, 5.76688], [-72.9007, 5.7661],
  [-72.89932, 5.76567], [-72.89867, 5.76747], [-72.89819, 5.76707], [-72.89842, 5.76633], [-72.8981, 5.76623],
  [-72.89816, 5.76609], [-72.89781, 5.76597], [-72.89816, 5.76475], [-72.89818, 5.76442], [-72.89807, 5.76428],
  [-72.89823, 5.76419], [-72.89804, 5.76384], [-72.89805, 5.7637], [-72.89762, 5.76374], [-72.89741, 5.76399],
  [-72.89761, 5.76421], [-72.89748, 5.76438], [-72.8974, 5.76482], [-72.89752, 5.76509], [-72.89541, 5.76444],
  [-72.89524, 5.76481], [-72.89474, 5.76465], [-72.89455, 5.76503], [-72.8941, 5.76491], [-72.89414, 5.76476],
  [-72.89324, 5.76428], [-72.89313, 5.76454], [-72.89239, 5.76432], [-72.89238, 5.76421], [-72.89208, 5.76414],
  [-72.89201, 5.76463],
];

const CASCO_DE_NOBSA: [number, number][] = [
  [-72.94218, 5.77678], [-72.94201, 5.77664], [-72.94186, 5.7762], [-72.94228, 5.77622], [-72.94314, 5.77585],
  [-72.94293, 5.77552], [-72.94266, 5.77477], [-72.94347, 5.77462], [-72.94338, 5.77438], [-72.94405, 5.77424],
  [-72.94409, 5.77388], [-72.94401, 5.77371], [-72.94352, 5.77359], [-72.94341, 5.7733], [-72.94342, 5.77303],
  [-72.94356, 5.77278], [-72.94354, 5.77261], [-72.94335, 5.7722], [-72.94337, 5.77181], [-72.94363, 5.77126],
  [-72.94369, 5.77082], [-72.94386, 5.77042], [-72.94373, 5.76988], [-72.94368, 5.76927], [-72.9435, 5.76891],
  [-72.94322, 5.76864], [-72.94306, 5.76791], [-72.94272, 5.7676], [-72.94232, 5.76761], [-72.94224, 5.76755],
  [-72.94172, 5.76639], [-72.9413, 5.76599], [-72.94162, 5.765], [-72.94103, 5.76513], [-72.94091, 5.7647],
  [-72.94002, 5.76485], [-72.94011, 5.76508], [-72.94042, 5.76543], [-72.93952, 5.76564], [-72.93961, 5.7658],
  [-72.93827, 5.766], [-72.93767, 5.76433], [-72.93588, 5.76456], [-72.93468, 5.76275], [-72.93544, 5.76249],
  [-72.93513, 5.7611], [-72.93482, 5.7611], [-72.93446, 5.75922], [-72.93344, 5.75931], [-72.93311, 5.75683],
  [-72.92942, 5.75892], [-72.93044, 5.76146], [-72.9302, 5.76201], [-72.9277, 5.76109], [-72.92722, 5.76108],
  [-72.92714, 5.76136], [-72.92761, 5.76163], [-72.92962, 5.76248], [-72.92998, 5.76297], [-72.93024, 5.76289],
  [-72.93046, 5.76329], [-72.9304, 5.76349], [-72.93018, 5.76359], [-72.93016, 5.76369], [-72.93042, 5.76396],
  [-72.93092, 5.76401], [-72.93105, 5.76466], [-72.9312, 5.76473], [-72.93158, 5.76473], [-72.9319, 5.76515],
  [-72.93242, 5.76559], [-72.93238, 5.76612], [-72.93253, 5.76629], [-72.93324, 5.76659], [-72.93335, 5.76657],
  [-72.93353, 5.76632], [-72.93377, 5.7666], [-72.93396, 5.76671], [-72.93633, 5.76687], [-72.93748, 5.76829],
  [-72.93796, 5.76901], [-72.9381, 5.7698], [-72.93626, 5.77034], [-72.93607, 5.77046], [-72.93526, 5.772],
  [-72.93522, 5.77229], [-72.9338, 5.77288], [-72.93387, 5.77311], [-72.93346, 5.77317], [-72.93363, 5.77449],
  [-72.934, 5.77434], [-72.93454, 5.77549], [-72.93508, 5.77527], [-72.93523, 5.77534], [-72.93499, 5.77578],
  [-72.93603, 5.77629], [-72.93625, 5.776], [-72.93628, 5.77552], [-72.93675, 5.7756], [-72.93682, 5.77548],
  [-72.93729, 5.7752], [-72.9376, 5.77555], [-72.93944, 5.7751], [-72.93953, 5.77577], [-72.93953, 5.77665],
  [-72.93988, 5.77655], [-72.93999, 5.77618], [-72.9407, 5.77597], [-72.94101, 5.77616], [-72.94118, 5.77652],
  [-72.94145, 5.77647], [-72.94175, 5.77682],
];

const CASCO_DE_FIRAVITOBA: [number, number][] = [
  [-72.99398, 5.6744], [-72.99425, 5.67406], [-72.99474, 5.67377], [-72.99545, 5.67271], [-72.99567, 5.67189],
  [-72.99669, 5.6696], [-72.99815, 5.67021], [-72.99907, 5.66833], [-72.99827, 5.66783], [-72.99833, 5.66707],
  [-72.9976, 5.66646], [-72.99723, 5.66674], [-72.99682, 5.66692], [-72.99617, 5.66689], [-72.99617, 5.66638],
  [-72.99458, 5.66615], [-72.99444, 5.66652], [-72.99425, 5.66647], [-72.99424, 5.66662], [-72.99419, 5.66661],
  [-72.9939, 5.66623], [-72.9936, 5.6655], [-72.99357, 5.66524], [-72.99366, 5.66441], [-72.99411, 5.66386],
  [-72.99239, 5.66329], [-72.99124, 5.6637], [-72.99172, 5.66416], [-72.99173, 5.66509], [-72.99156, 5.6665],
  [-72.99039, 5.66589], [-72.99031, 5.66609], [-72.98973, 5.66573], [-72.98958, 5.66603], [-72.98926, 5.66716],
  [-72.98835, 5.66697], [-72.98817, 5.66734], [-72.98887, 5.66762], [-72.98839, 5.66858], [-72.98898, 5.66893],
  [-72.99022, 5.66945], [-72.98943, 5.67116], [-72.99191, 5.67284], [-72.99219, 5.67248], [-72.99331, 5.67325],
  [-72.99302, 5.67366], [-72.99309, 5.67383],
];

export type MunicipioVecino = 'Nobsa' | 'Firavitoba';
export type Pueblo = 'Nobsa' | 'Nazareth' | 'Firavitoba';

const anillo = (limite: [number, number][]): Point[] => limite.map(([lng, lat]) => ({ lat, lng }));
const MUNICIPIOS: Array<{ nombre: MunicipioVecino; anillo: Point[] }> = [
  { nombre: 'Nobsa', anillo: anillo(NOBSA) },
  { nombre: 'Firavitoba', anillo: anillo(FIRAVITOBA) },
];
const NAZARETH = anillo(CASCO_DE_NAZARETH);
const CASCOS: Record<Pueblo, Point[]> = { Nobsa: anillo(CASCO_DE_NOBSA), Nazareth: NAZARETH, Firavitoba: anillo(CASCO_DE_FIRAVITOBA) };

/**
 * Los demás pueblos cercanos cuyas direcciones se saben ubicar (15/12/2026).
 *
 * Saber ubicarlos NO es despachar allí: lo que se atiende lo decide
 * `cobertura()`, con `municipioAtendidoDe` y `esMunicipioAtendido`. Pero «Calle 5 # 3-20, Tibasosa» se
 * buscaba en las calles de Sogamoso, y el taxi salía para otro municipio.
 *
 * El centro es el punto medio de las direcciones del DANE en cada casco (los
 * de Chámeza y Belencito, de OpenStreetMap) y el radio cubre el casco.
 */
export type PuebloConocido = Pueblo | 'Tibasosa' | 'Corrales' | 'Monguí' | 'Tópaga' | 'Gámeza' | 'Iza' | 'Duitama' | 'Chámeza' | 'Chámeza Mayor' | 'Belencito';
export type MunicipioConocido = MunicipioVecino | 'Tibasosa' | 'Corrales' | 'Monguí' | 'Tópaga' | 'Gámeza' | 'Iza' | 'Duitama';
const OTROS_PUEBLOS: Record<Exclude<PuebloConocido, Pueblo>, { centro: Point; radioKm: number; municipio: MunicipioConocido }> = {
  Tibasosa: { centro: { lat: 5.74671, lng: -72.99953 }, radioKm: 1.5, municipio: 'Tibasosa' },
  Corrales: { centro: { lat: 5.82938, lng: -72.84397 }, radioKm: 1, municipio: 'Corrales' },
  Monguí: { centro: { lat: 5.7219, lng: -72.84956 }, radioKm: 1.2, municipio: 'Monguí' },
  Tópaga: { centro: { lat: 5.76848, lng: -72.8329 }, radioKm: 1, municipio: 'Tópaga' },
  Gámeza: { centro: { lat: 5.80271, lng: -72.80506 }, radioKm: 1, municipio: 'Gámeza' },
  Iza: { centro: { lat: 5.61225, lng: -72.97954 }, radioKm: 1.2, municipio: 'Iza' },
  Duitama: { centro: { lat: 5.81192, lng: -73.02642 }, radioKm: 3.5, municipio: 'Duitama' },
  Chámeza: { centro: { lat: 5.76937, lng: -72.91997 }, radioKm: 1, municipio: 'Nobsa' },
  'Chámeza Mayor': { centro: { lat: 5.76542, lng: -72.91023 }, radioKm: 1, municipio: 'Nobsa' },
  Belencito: { centro: { lat: 5.77314, lng: -72.88708 }, radioKm: 1.2, municipio: 'Nobsa' },
};
/** Código del DANE (Divipola) de cada municipio, como va en `direcciones-dane-vecinos.json`. */
const DIVIPOLA: Record<MunicipioConocido, string> = {
  Nobsa: '15491', Firavitoba: '15272', Tibasosa: '15806', Corrales: '15215', Monguí: '15466', Tópaga: '15820', Gámeza: '15296', Iza: '15362', Duitama: '15238',
};
/** Cuánto puede salirse de su casco una dirección de un municipio sin límite trazado aquí: alcanza a sus veredas cercanas. */
const RADIO_DEL_MUNICIPIO_KM = 6;
/** El radio del casco de Nobsa, Nazareth y Firavitoba, desde su centro. */
const RADIO_DEL_CASCO_KM = 1.2;

const otro = (pueblo: PuebloConocido) => (OTROS_PUEBLOS as Partial<Record<PuebloConocido, { centro: Point; radioKm: number; municipio: MunicipioConocido }>>)[pueblo];

/** El código DANE del municipio de un pueblo. */
export function municipioDelPueblo(pueblo: PuebloConocido): string {
  return DIVIPOLA[otro(pueblo)?.municipio ?? (pueblo === 'Firavitoba' ? 'Firavitoba' : 'Nobsa')];
}

/** Si un punto queda en el casco de ese pueblo, donde vale su nomenclatura. */
export function quedaEnElCasco(point: Point, pueblo: PuebloConocido): boolean {
  return haversineKm(point, centroDelPueblo(pueblo)) <= (otro(pueblo)?.radioKm ?? RADIO_DEL_CASCO_KM);
}

/** Si un punto puede ser de ese municipio: por su límite oficial o, donde no lo hay aquí, por la cercanía a su casco. */
export function quedaEnElMunicipio(point: Point, municipio: MunicipioConocido): boolean {
  if (municipio === 'Nobsa' || municipio === 'Firavitoba') return municipioVecinoDe(point) === municipio;
  return haversineKm(point, OTROS_PUEBLOS[municipio].centro) <= RADIO_DEL_MUNICIPIO_KM && municipioVecinoDe(point) === null;
}

/** Dónde se recoge, para los mensajes. */
export const DONDE_SE_RECOGE = 'Sogamoso, Nobsa, Nazareth, Firavitoba, Tibasosa, Corrales y Monguí';

/**
 * Los municipios que se sumaron el 15/12/2026, aprobados por el dueño. No
 * tienen su límite trazado aquí: el casco se reconoce por la cercanía a su
 * centro y, en sus veredas, decide el municipio que diga Google. No tienen
 * cola de turnos propia.
 */
const ATENDIDOS_SIN_LIMITE = ['Tibasosa', 'Corrales', 'Monguí'] as const;
export type MunicipioAtendido = MunicipioVecino | (typeof ATENDIDOS_SIN_LIMITE)[number];

/** El municipio cercano donde cae el punto, si se atiende y se sabe sin preguntarle a Google. */
export function municipioAtendidoDe(point: Point): MunicipioAtendido | null {
  return municipioVecinoDe(point) ?? ATENDIDOS_SIN_LIMITE.find((m) => quedaEnElCasco(point, m)) ?? null;
}

/** Si ese nombre de municipio (como lo dice Google) es uno de los cercanos que se atienden. */
export function esMunicipioAtendido(nombre: string): MunicipioAtendido | null {
  const n = sinTildes(nombre);
  return esMunicipioVecino(nombre) ?? ATENDIDOS_SIN_LIMITE.find((m) => sinTildes(m) === n) ?? null;
}

/** El municipio vecino donde cae el punto, por su límite oficial: Nobsa o Firavitoba. */
export function municipioVecinoDe(point: Point): MunicipioVecino | null {
  return MUNICIPIOS.find((m) => pointInPolygon(point, m.anillo))?.nombre ?? null;
}

/** Si ese nombre de municipio (como lo dice Google) es uno de los vecinos con límite trazado aquí. */
export function esMunicipioVecino(nombre: string): MunicipioVecino | null {
  const n = sinTildes(nombre);
  return MUNICIPIOS.find((m) => sinTildes(m.nombre) === n)?.nombre ?? null;
}

/** El pueblo de un punto: Nazareth si cae en su casco, si no el municipio vecino. */
export function puebloDe(point: Point): Pueblo | null {
  if (pointInPolygon(point, NAZARETH)) return 'Nazareth';
  return municipioVecinoDe(point);
}

/** El centro del casco de un pueblo, para sesgar la búsqueda de Google. */
export function centroDelPueblo(pueblo: PuebloConocido): Point {
  const conocido = otro(pueblo);
  if (conocido) return conocido.centro;
  const c = CASCOS[pueblo as Pueblo];
  return { lat: c.reduce((s, p) => s + p.lat, 0) / c.length, lng: c.reduce((s, p) => s + p.lng, 0) / c.length };
}

const sinTildes = (texto: string) =>
  texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9ñ]+/g, ' ').trim();

/**
 * Antes del nombre, estas palabras dicen que NO es donde está el cliente: es
 * una vía que va hacia allá («vía a Nobsa», «salida a Firavitoba»), o un
 * negocio o una iglesia que se llama así («colegio Nazareth»).
 */
const NO_ES_EL_PUEBLO =
  '(?:via|km|kilometro|carreteable|drogueria|rapido|terminal|avenida|av|autopista|variante|carretera|salida|entrada|camino|rumbo|hacia|para|desde|glorieta|puente|paradero|flota|colegio|iglesia|capilla|parroquia|jardin|hogar|tienda|panaderia|restaurante|hotel|conjunto|edificio|urbanizacion|barrio|transportes|cootrans|cooperativa)';
const NOMBRES: Array<[RegExp, PuebloConocido, MunicipioConocido]> = [
  // Los sectores de Nobsa van antes que Nobsa: «Chámeza Mayor, Nobsa» es el sector.
  [/ chamez[ao] mayor /, 'Chámeza Mayor', 'Nobsa'],
  [/ chameza /, 'Chámeza', 'Nobsa'],
  [/ belencito /, 'Belencito', 'Nobsa'],
  [/ nobsa /, 'Nobsa', 'Nobsa'],
  [/ nazareth? /, 'Nazareth', 'Nobsa'],
  [/ firavitoba /, 'Firavitoba', 'Firavitoba'],
  [/ tibasosa /, 'Tibasosa', 'Tibasosa'],
  // «Los corrales» no es el pueblo.
  [/(?<! (?:los|unos|las|unas)) corrales /, 'Corrales', 'Corrales'],
  [/ mongui /, 'Monguí', 'Monguí'],
  [/ topaga /, 'Tópaga', 'Tópaga'],
  [/ gameza /, 'Gámeza', 'Gámeza'],
  [/ iza /, 'Iza', 'Iza'],
  [/ duitama /, 'Duitama', 'Duitama'],
];
/** El nombre de cualquiera de ellos, para quitarlo del texto. */
const TODOS_LOS_NOMBRES = 'nobsa|nazareth?|firavitoba|tibasosa|corrales|mongu[ií]|t[oó]paga|g[aá]meza|iza|duitama|ch[aá]meza(?:\\s+(?:mayor|menor))?|belencito';

/**
 * El pueblo que nombra una dirección: «calle 5 # 3-20 Nobsa», «Nazareth,
 * frente a la iglesia». La misma nomenclatura existe en Sogamoso, así que
 * una dirección que nombra el pueblo no se busca en los datos de Sogamoso.
 * Si el texto nombra también a Sogamoso, manda Sogamoso.
 */
export function puebloNombrado(texto: string): { pueblo: PuebloConocido; municipio: MunicipioConocido; sinElPueblo: string } | null {
  const t = ` ${sinTildes(texto)} `;
  if (t.includes(' sogamoso ')) return null;
  for (const [nombre, pueblo, municipio] of NOMBRES) {
    const hallado = nombre.exec(t);
    if (!hallado) continue;
    const antes = t.slice(0, hallado.index + 1);
    if (new RegExp(` ${NO_ES_EL_PUEBLO} (?:(?:a|al|de|del|la|el) )*$`).test(antes)) continue;
    // El texto sin el nombre del pueblo ni lo que lo acompaña («en», «de», «municipio de», «boyacá»).
    const sinElPueblo = texto
      .replace(new RegExp(`,?\\s*(?:\\b(?:en|de|del)\\s+)?(?:\\b(?:el\\s+)?municipio\\s+de\\s+)?(?<![\\p{L}\\d])(?:${TODOS_LOS_NOMBRES})(?![\\p{L}\\d])\\.?`, 'giu'), ' ')
      .replace(/,?\s*\bboyac[aá](?![a-zñ])/gi, ' ')
      .replace(/,?\s*\bcolombia\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s,.-]+|[\s,.-]+$/g, '');
    return { pueblo, municipio, sinElPueblo };
  }
  return null;
}
