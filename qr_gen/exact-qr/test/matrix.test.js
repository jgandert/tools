import { test } from 'node:test';
import { strictEqual, deepStrictEqual, ok, throws } from 'node:assert';
import { createHash } from 'node:crypto';
import { buildMatrix, dataCodewords, matrixPenaltyParts } from '../src/matrix.js';

// ISO/IEC 18004:2024, Table 7: message codewords INCLUDING headers and
// padding. These were checked against Table 7, not obtained from matrix.js.
const CAPACITIES = `
19 16 13 9
34 28 22 16
55 44 34 26
80 64 48 36
108 86 62 46
136 108 76 60
156 124 88 66
194 154 110 86
232 182 132 100
274 216 154 122
324 254 180 140
370 290 206 158
428 334 244 180
461 365 261 197
523 415 295 223
589 453 325 253
647 507 367 283
721 563 397 313
795 627 445 341
861 669 485 385
932 714 512 406
1006 782 568 442
1094 860 614 464
1174 914 664 514
1276 1000 718 538
1370 1062 754 596
1468 1128 808 628
1531 1193 871 661
1631 1267 911 701
1735 1373 985 745
1843 1455 1033 793
1955 1541 1115 845
2071 1631 1171 901
2191 1725 1231 961
2306 1812 1286 986
2434 1914 1354 1054
2566 1992 1426 1096
2702 2102 1502 1142
2812 2216 1582 1222
2956 2334 1666 1276
`.trim().split(/\s+/).map(Number);

// Independent python-qrcode 8.2, not generated from this implementation.
// One SHA-256 per version/level over ALL EIGHT actual module matrices, in
// ascending mask order, row-major, a byte per 0/1 module. No quiet zone.
// Reproduction and ReportLab cross-check: docs/matrix-sources.md.
const GOLDENS = `
ef2f2f201bf753a5fb2048c6e432a7415f355b0039143deb3d1ffaa7828d5912 e5ccd8d9ec3a840711a2a36833e999c2250efed397eebf21f24cf5442a63b6ec 8a7ce580ab58eb7e10ee59e46a996ab055aaa5935e7e2af6db7fcad75580caab 02ae1dcf033af3819f5318427ca3a01270a21a7200fdfc33d98a06283af48a8c
a3634461e67e4c3450f98a67f6c14a0416f53827d458567362a491fff894108c 52be1fd1eabd695a47728d10332c68a7bc5b85d0f2441ca2b8ddf5bc3de3687d c1df4b8c91c4b9781ef3808866b7ffc12605b84b86c45c275d658b0a579a72f0 0fabd2497ee3a3710be8169b747afa596133c97b8cb66b86609f15c2500bdd94
1e81533b453ed9351c1b99db3e6667052516af7823488ce8d471aaa098f8edf0 5a7469a8c939d59c35bec848400e9e77c548e4e392606e14d9c03ca730a3c1fe e22fc9742bcff8cadc4173399735b92244e03e4c5d7d4c015a30b110cfc6d844 0d2cde3eea17657be281b39e42c0c496ae22fe701c791f1cbdd48e583de8a243
3d601ba62d3ba8d1fc6ce145b6ccd30dd619a52ccd34e983b5e07825c582dfea b996fcd4ff5bb8233d1356c60d2cde9c3fcb10a2e2f6172410d25de6d5882dad fac346f5789eee0c394008262d45783a7d9ad7c556f1b22184072869f0c8cc35 29dae1c245f8517c3350a5ef94c28f40c0bbd2e550f76fd8df5175ea21819bb7
d4da7b2bc820a1031de20b03fe6bfb4b014069f55a48f04228e743917dd6ae84 9d8592e3f5b270e85926b6f1a84f22e8dcc2d845775a17ecc8e36d7354504ae8 f15e19d2beb66d9eb0a4a09872feca1b7ecf7cf085c05ba9c094b551f2407ee2 2d7f8631ad6b9c6d40461841d1b59a39f161ddf4dc660b91a9b9a735e8e78048
89127e034ae9273a5a1987dcab796acf560cfe6fc37759fb3fdb93f6dc5c3743 c77bebee12c85e7c0b8e207a2d2202a57b3d545f9a8285879f3f1fdf1f056e07 22ace405866a8b683d6be774b08d8ad102f92070835d7a386d5d3d1a447263cf 33ae3954b500e30b8d3e68e68e78056f286d544bdcb0bf018ad510cb96c83a9c
65251f52062be4d5a7674e9d657fdff9002f48fd1078b485886990655f7670e7 a33d91ca45f8f5c6e73b4e2ebd82ce1ee952ed2c49bfe3574fc51973514f2568 3dc80e38fe8e338054f61754111eb9e8e7fdbde5a6c9221fe94f9084a857794c 0a92c649348c66d9b09532fa483ce8efd649bd1f429b4784944c17dcaa4fbd4a
6c6169cdf2096cc52e1adfa47ded00a3f6a53d0e735e9317ac61cfacd7955897 5354157adf6a34d294c93c7499a89f1ac0dbc6a9f27230a231e44d69ad66a544 d39ae7ad8597d0462db66921b2d867036cd849076087f4ca43ecd21d1a5416a9 b6a1e65a440dfc73b2e8582552db420140372e91fc3430229c7a6dd944a35589
db98e30b7797e0298a75cd04d4c5821ea14ca64bdc976b910e38eea61f29b59e e5e9c5b449335b71d5a996af8ca23ba9cf4bb8534f4316d4e430cde7b714347c bb8a94ddbe14577ac580ecb248d8b222016cb5d054dcb4c9359550b2a185fd29 dc511be2b81614bf25dec0361ef4bd1f5e941b339fd171845ddd2ab747f61a6a
47d631a5786bfa746e692da636e2a0e294bc45d429765fd605b04aee637a637a 8c8d450c3e4ca414efe501ff1c3b508c7deb1fd294fb741fcd6c4094ec2672a8 f8aa9dfe6053f5f6ba0de683f7df7951c6c732a19228d5942985d10277b369c0 71e50cd1aeb4b3ca6ada24b69d81063155f54bc53bbd43c39fb48b2ecb2ae753
5a4d91501a13b1456ea05a6150c076846b9f4d5d94d229bacfa5d35e8da5bf8f aad28750bd2b7a65ad409bb84263681c76adf7d12bac78d10634d30fc5880b46 1b3fcc80bbe7823ddbe278f2d3741337e7abcd70834fe5b1a161a8198929b00d d1a3c3253fb28d67d30349884dd7d8d18830592278ac0df1acba49c4aa2935a6
29d8c18ea83394be4d29174c39526a5b3ca8897f94f3c122754a7368d823d3fd ec20dad5d4917069471a1aa2a66d9a02a6e096017f06f402142468385efd31b8 c02f410669b4bfadfe7c7f1b5ef9a32f36358197b28b3c024ed638b40dcd4434 9604552b0c695e060a184c0cabdebd0f49e45c69365dda8ef211a973f9dee04f
024edca9f811d05ddb50e4f384e710fbacb56c6099b67aa1b23df612a2526574 d03373991daf8c1005642657e962db463186a1a196c0e944da85a0048ff0de77 7eadd1e284afaba018018496462583435e01a99c321e03ebf17915fe6af6e79e c75be2d8a71bb6532fd4dd578dbd3bc711038ff83fabc7094802730d20b94a96
4b519b5aa92b94e004c492fe8ab8d29b57d0cfa90f814ea61e71ffab96a549a3 19fb8e899d980b035d840d83e17b5d8a21317978443cab62ba85e011a0b519dd 669d934dd27d0183694a42954cb6894eb76d8bef1cd84cdf0586a394ba73e994 cb0a161426f8fc10195d5b7908783bceb8323e3afa26f09f668d9478f7b3740d
3e05eb810463bcfae17ca9fef589327aa4313250c7185f2159f40655710adc84 8a9b2a7caa94bfe104b51e2fda40b19235d0f412eedf64016a788afebc0b8074 1cf7fbe785668fa8699e742f73dc188f9d74663473b4369c2a6ea1a40c436a13 135d58996c27456c510fd34736e5c41383bce41bb9e3bdeda77a92e85503cb0f
4d26e76d6662e94df13da23a773174aa37b1fe09ac257901028fad31c53d1e0a 4a1489ff5654a48976250b96dd1a279b5251537b1764cc0ab258a5f6fe84efef 5672c3b3df4731705c5a49310d2d1ef5412c0dd4fbd10dfa0c26620f03dc9286 023de59e3f8ef8707f277cf18725e4dd23e36b9fc462066635521c758d0817ed
1e116093050f983320439c855f22b0979ed2b648f58482654cfa63837ddb55b3 06f678b22de7295bb19060dc9568a1cae14abbfded1396afc367731f012d3a99 757bb31ff9fb710eac46ac5115ad3104a96defd98cb6136746d92dc3e2cec294 2449cbd0b5661b580e0caeb24b7a2d68a09cdd932a58d35fe3839b7e58625a94
64f1c19906fd8bcbf1f395173a82621d871c1b4afb9fcd1dfb6219680979c202 afdf8bb2a5d364d717aa21979cc8fd4b9ca6b8f249576eaf61ef7164d727499b 7d71c8a6690b1ce72df1874b4883827d7235c64917f14c2e15e7cb2fe3d12dcf 050aaa242342788b478f173f7b7b4b98e22610cfa6a2f210f17684ac5760b8d9
d1981c5b8e81a31bb6d50f7941f05f2dc8d3296800521010951496a8fea16eab b938a01efb4774974ace59e9c9d418eec728d3c3553a4f9daec8513d356ec968 4167a51cd6b4fcb6b67d7c3e8b4d2458412f87f6a2f1d0ec26c35429cce80d6d 25cdf40798d23910a1738738e78463f23f9bb1f339cf9c1cd0a2c5976426b765
61fb73dca4970f15a3981d0f9ebdf2e3ba9f50262720c75627e372e2ecf5324f fdb7fe5506e0d31850dc2b3bbd01965d8bbebc3258eae14ead05fc122c674cad 3bf318d40e7505c4054805a830cdd0d131245298a42254d1f2d1eb3fa9bdb14d 4cf0d5d8a8a7b3e6b8b395810c2ef818d68c08c90dcc28178ef734df6013cdcf
a714d3bc9f59e7741f11883bbcfa0704df11737119daedbf7d38dbb0879d8596 ebfb93226072e5cf81eb4dd7678a0a2458b9fac286649d5f5972e0f0980adff1 8b0973212dbc3d4ffdcb38494aceb4385e9588782d4d9a7b992e4b3965004568 f163e4ede058fb4641aea9400c3c71a89355425775e28410261b810439550f42
a4af239a2df4e59bdb0ecae038f947986ab5bebb6dd2c8c8f5b479a70c253dab 52c861f928ab7cd65688bb3f89c84d3e6500c136a403a1397913db95326c0dc0 98f0982e286f5ec60d76e17d9efa0b117fb68be0f3edbc1e606709c04c6e970c e596d2f88d632ce415b6cce567d525efdea17b5575d42ac9cdd9fcbd4a6970da
61487d55817db6198bdee5bc26148aab7fbddb9df4446566389416df768f965e 09e3ea003b6122dbe9933839843bb5937da9d3be594a6cb69797946f5436e918 f233fb1795b9dc5ae218a2d42baef6387585231c210e9ba5ff87c3f5be5d0503 028a68c5b4a0c780dfd3bf0d8552547514c29a31aa30e92ebf44cf59f7468991
890e70d840d3ad5fcb66f22eac4ab6893693e95e8f3aa23123fc19535ed21850 86959fe9860fd44b9d938afa84b01d21db2be7ee0ab5b0bf4af1a37e27e2555b ed6cde18ba52fc7fc618f6a91808466e6b287e55036755bb5b18b70b751b4aad 0e479e21770a526fb3dfd475876c7479e9e807f40e3ce531d3cb35ab4ca3d594
cc5c334c13b6d9c5e3f46b4dc222b057201645b8e0e1afd1c132568b4c33e40f f3476d7076e17bc7d2266f460011ba258105bea4662a9e10c54e0e8d7c92fa14 e9ec33e0bf48847f89938f64a6eda629771b32e9bf18eedb5127a5b785279caf 88cf45bd70df223d7ff01ae4387b2744623de3ee2bb2fad612a312e4f5d08819
1a2704fe8da55348eb6dddce90610a193a452075cf86fcd62aebcaf07efc38ad 3a33d71c71d89548a981af6cd193b32b6e9c253f64847a8fd1e373e08c96c48c 2fc3902bcd9a4801fb7659f18e46cded27ff85885758c53b15efd824a740af99 52652828397501f638c3d38c651f9269b360116697ffc00d554e40ffa8a61e62
493c1451f45707398fe89dc348476d0198445bbcff9a7ef042441bae7a733a0b 258808dad635a768f218aabd4964c5f413e682580a018e8ba79337c1f2b5743f 3db7b5497aa60967fabb3790a1403fd74621354479eafa69541b7b8d4ae3006a 41dd0341d00a16b0844bd32db94709c657805774527f33ceec60ccd823f6e252
26a5773df15852e588fceb57fdba7ddc49e439dee9418630b7830069ee670f71 14f8c3f7394080d55d3472ffdad8f43ab7eb1135ae52a6715c517466c469e65b aa340720319153a9b993cfb8d22c29dcfa76f6f2787879de67b6a587a5958b27 adb57a3ebdb53f9ed338cbb88fa41d9882e7cc677970411fbcda43070981d3a7
56695e4b6fbc40f1b683942c046e7a0617a05861c9bb16a02f3dfd97a7f2d46d 5c9ed0aa8801734048f83c4da94643b72e18d80cf20b3ab0585c27e6e084ed95 0de6baf5d3710582ccfb5b670d212f4a5ffa07222b8badb92d91c771ebc78632 76fcbfb687d42e0b2f9e5644fc901c94d0e4ec44fafc220a9a12a102a04ea88b
88d28af9be3c44577520f1d208c460f9512d7269dc570d711a4c898adbf2e707 4a4bbf20890771709d4db49aec8cae7fb3378121ddfdac45f2043cf8e975586f 70ed41ada0c73d6a0debca1761c3a2fe55277382b5e303f45d8fb4de657a0593 c3b8b766925b633bf851b907679668309c34d1290dc3dd3b8b094564e7b42810
70fde71a19e4f63e7f6f2e8f5306043cf0aca9ccbc7bb8e76ff75763f1f03fbd 987b24080d69171c2e54cb4b20222d5450eebf4e7c89a57968edaf973db47dc2 39f6e2d7343d2ae8d5c222ea9da4c3bcf076c22e65f544a863a516b49d164d8c 16bc240dbb093e380716e9980699f8c20d1714a26b0e9b6046bed409af88cbed
200f53b625c606de82309c3d154f07f00246357842f1788de3126d41aa5d71e0 245c21e72e08e05533f415c2139a6e7d4ed90292706b1dc43a483d6f3df7b303 9ed66d610eaf2115702fb5d1d0cc52dda99b9507b0bfd4366dadba86801225fd fb83bef581dee8f4fb0d994ab62f347246c7dce1dd51ae8ff0b768cdf58b60eb
a20dd90b91d49f58a70e0f871eb1421d3bf8e1d58fb78404b410e98658dbb708 49baab3e29b19cd6688b3222caac3ed51a3c65ad4ade468854862c5728a4f3f7 b9c1089e432fd95bfdc53f431b6b9ff52575502d0ed9adc1bebd2036bf5ea24e 707c7bf1b4f356ee96c53d562526d861b88ad2c8984c6e70904967857206d57a
5110be3b20babe2700cb54944cf127dd2c5a3910bf4a15b4f3444cf2f5357982 f5051092bbc2e0b364fa3f47b65bf0442ab88731329091769b83a95a76ef6681 f923dc2d925a5e19321676b086c8573257b6a1e43eb8e4c39f74719c7fb3ada5 4ea999565d8e03a8e43be16afa6e73477e5839cf5bcb584f30177f71ce6c22b6
1ba5cf3014f70308aaedd3fa7b00725e56b5c0b14f82eba99f6275e827cc779f 13fcf16ca8b6e6a3a4627b07832e0d0063eb0bdb6f23eada61a45312ff4f3469 b07a799be75a47d05a5267ab54dc53124ee19a1c168428da2900be65e4012f42 c54b6cb830e2c5a998545f0295fff9cf02060c4e4a8e6fe476b7569656db4769
1c956415d9fbe00a8db9af5ff464a15bfa47d2b678a9df09234e8717e6074232 52dc136f7a47f68bb7ddb6c0f3be1c842a6ad91330118e12a550670beb9e8401 637535a6d99b41f09cd7bd51b3956b4188ac8ed44056c86105f998be62109cb0 f040e67ca3366e59b4fa6aa9c22e3fd623082ea9c086c00538402adf584ce292
6922fefe75c5ee6f3952f888003d696dd29f710ce29f192587d0cd6348250150 82d331e701ee4f05a1b9200b7988e53434013b2a20e4a091928e7642bc4af6fd dfad998c9ad16184408075bacd71fe3b50be4d3b22d92b4b4269f41b9425fd35 69c35c83901af25a6635812435d039fa0b5d0b4c8e121e792acb340164a2d7d6
eb62f6bc3251fcc30c7ca7675231199197344921a7bb5f46fa1babc3af4ff0ed b3c9962fad6afd327ec361cd61d79c87f377a5aac9bac1afa43f8d06197ec9ee b22121d5e900f9ba01c17416a1f6b33331e64dc1a7799c0fafc9bd8dc361c101 5dda626cf6b840fffe25a2950219d39059237748c82ffd21c91a1752e81f3af9
f1bc24aa3dedee37f184a883849a23540762742e64e7e5b84ade6597d3b53435 7f15c39c2e3a7d5937959ba0948154e1a9f9388f4bdb74d74ab5f8df48b8079d e4763226fb972aa22b52b6aace82e9ca93801dd89be521d2e4d07f600b08d1c5 fb393174a0398e6c4406d27bf222d361ced3e5525e1c41f594123342220bca02
bbe910a5781a58fabd0e6bb13d849ce37fdb6344c7d897843a0e3da8badc3293 4cd2f9b716851268967962e25aad656ab55420e6fac469294210523901eb622e a54c1576c90f1478953a89492f6f4678c4dc2dd49bd5c8f59bfb7de761ac5574 47a0999d8f85df52ae4156e09cf74954a5cde854e9dfedc5c1647580ea3ee64d
`.trim().split(/\s+/);

function fixtureByte(i, version, levelIndex) {
  if (i % 37 === 0) return 0;
  if (i % 41 === 0) return 255;
  return ((i * 197 + version * 29 + levelIndex * 53) ^ ((i * i) >>> 3) ^ (i >>> 5)) & 255;
}

function readPenalty(modules, side) {
  const { runs, boxes, finders, balance } = matrixPenaltyParts(modules, side);
  return [runs, boxes, finders, balance];
}

test('ISO capacities and 1,280 fixed-mask matrices agree with external fingerprints; automatic masks minimize the completed symbol', () => {
  strictEqual(GOLDENS.length, 160);
  strictEqual(CAPACITIES.length, 160);
  for (let v = 1; v <= 40; v++) {
    for (let lev = 0; lev < 4; lev++) {
      const ecc = 'LMQH'[lev], key = 4 * (v - 1) + lev, side = 4 * v + 17;
      strictEqual(dataCodewords(v, ecc), CAPACITIES[key], 'Table 7: ' + v + '-' + ecc);
      const data = Uint8Array.from({ length: CAPACITIES[key] }, (_, i) => fixtureByte(i, v, lev));
      const original = data.slice();
      const hash = createHash('sha256');
      let bestCost = Infinity, bestMask, bestModules;
      for (let mask = 0; mask < 8; mask++) {
        const result = buildMatrix(v, ecc, data, mask);
        strictEqual(result.mask, mask);
        strictEqual(result.modules.length, side * side);
        ok(result.modules instanceof Uint8Array);
        hash.update(result.modules);
        const cost = readPenalty(result.modules, side).reduce((a, b) => a + b);
        if (cost < bestCost) {
          bestCost = cost;
          bestMask = mask;
          bestModules = result.modules;
        }
      }
      strictEqual(hash.digest('hex'), GOLDENS[key], 'fixed-mask modules: ' + v + '-' + ecc);
      const automatic = buildMatrix(v, ecc, data);
      strictEqual(automatic.mask, bestMask, 'minimum mask: ' + v + '-' + ecc);
      deepStrictEqual(automatic.modules, bestModules);
      deepStrictEqual(data, original, 'input was not modified');
    }
  }
});

const WORKED_DATA = Uint8Array.from(Buffer.from('10200c566180ec11ec11ec11ec11ec11', 'hex'));
const WORKED_MASK_2 = [
  '111111100101101111111',
  '100000100111101000001',
  '101110101000001011101',
  '101110101100001011101',
  '101110101011101011101',
  '100000101000101000001',
  '111111101010101111111',
  '000000001001100000000',
  '101111100100101111100',
  '000101011010100101100',
  '001000110101010011111',
  '000010000100000111100',
  '000111111001010010000',
  '000000001011111001100',
  '111111100110101100000',
  '100000101011111000101',
  '101110101000100101100',
  '101110101100100100000',
  '101110101011010010100',
  '100000100000000110110',
  '111111101111010010100',
];

test('Annex I.2 numeric 01234567, V1-M, fixed mask 2: all 441 modules', () => {
  const actual = buildMatrix(1, 'M', WORKED_DATA, 2).modules;
  const rows = Array.from({ length: 21 }, (_, y) => Array.from(actual.subarray(y * 21, (y + 1) * 21)).join(''));
  deepStrictEqual(rows, WORKED_MASK_2);
});

test('penalty components for all masks + real tie, compared to an independent literal-pattern scorer', () => {
  const fixtures = [
    [WORKED_DATA, 0, [[155,102,800,0],[180,153,920,0],[206,111,800,0],[187,105,880,0],[196,174,880,0],[220,177,1000,0],[191,108,880,0],[176,150,800,0]]],
    [Uint8Array.from(Buffer.from('3c5e81b40c5ec68e04a3406c97d63cfb', 'hex')), 2, [[166,120,920,0],[159,135,880,0],[193,138,720,0],[174,102,880,0],[196,135,720,0],[190,153,720,0],[194,144,800,0],[174,141,1040,0]]],
  ];
  for (const [data, selected, parts] of fixtures) {
    for (let m = 0; m < 8; m++) {
      deepStrictEqual(readPenalty(buildMatrix(1, 'M', data, m).modules, 21), parts[m]);
    }
    strictEqual(buildMatrix(1, 'M', data, null).mask, selected);
  }
  // Masks 2 and 4 both cost 1051 on the second fixture.
  strictEqual(fixtures[1][2][2].reduce((a, b) => a + b), 1051);
  strictEqual(fixtures[1][2][4].reduce((a, b) => a + b), 1051);
});

test('mixed alphanumeric/byte example V4-Q: independent score breakdowns and exact automatic matrix', () => {
  // 50 alphanumeric characters through EXAMPLE.TEST/ and ten lowercase bytes.
  const data = Uint8Array.from(Buffer.from('2193e8912ab5a2e6c85f42a0c1e4f0c95e91b3fa319969b481fcfe76ebbf777fdfd4954440a6576656e7467756964650', 'hex'));
  const parts = [[331,348,840,0],[309,312,880,0],[427,417,800,0],[390,393,760,0],[319,321,880,0],[344,345,840,0],[324,306,880,0],[335,369,920,0]];
  for (let mask = 0; mask < 8; mask++) {
    deepStrictEqual(readPenalty(buildMatrix(4, 'Q', data, mask).modules, 33), parts[mask]);
  }
  const q = buildMatrix(4, 'Q', data);
  strictEqual(q.mask, 1);
  strictEqual(createHash('sha256').update(q.modules).digest('hex'), '42752ee74fef39b738c942e4c50840d5e95789f95f19f76577ba39ab54548756');
});

test('N3: exact integer-scale ratio; minimum clear flank per orientation; optical boundary only for N3', () => {
  const twice = '11001111110011';
  const lines = [
    ['1011101', 80],                         // both sides open to the light surroundings
    ['1011101011', 40],                      // only the left margin supplies four units
    ['1101011101011', 0],                    // only one white module on both sides
    ['1100001011101000011', 80],             // two qualifying four-wide internal flanks
    ['11000101110100011', 0],                // two three-wide internal flanks
    [twice, 80],                             // exact 2:2:6:2:2 core
    ['11' + '0'.repeat(8) + twice + '0011', 40],
    ['11' + '0'.repeat(7) + twice + '0'.repeat(7) + '11', 0],
    ['11' + '0'.repeat(8) + twice + '011', 0], // opposite flank narrower than the 2-wide unit
  ];
  for (const [line, penaltyPerLine] of lines) {
    const n = line.length;
    const bands = Uint8Array.from(line.repeat(n), Number);
    strictEqual(matrixPenaltyParts(bands, n).finders, n * penaltyPerLine, line);
    const vertical = Uint8Array.from({ length: n * n }, (_, p) => bands[p % n * n + Math.floor(p / n)]);
    strictEqual(matrixPenaltyParts(vertical, n).finders, n * penaltyPerLine, 'transpose: ' + line);
  }
  deepStrictEqual(readPenalty(new Uint8Array(25), 5), [30, 48, 0, 90]);
  strictEqual(matrixPenaltyParts(new Uint8Array(9).fill(1), 3).boxes, 12); // four overlapping 2×2 squares
});

test('N4: inclusive closest five-percent bands, including exact threshold cases', () => {
  for (const [count, penalty] of [[0,90],[39,20],[40,10],[44,10],[45,0],[50,0],[55,0],[56,10],[60,10],[61,20],[100,90]]) {
    const data = new Uint8Array(100);
    data.fill(1, 0, count);
    strictEqual(matrixPenaltyParts(data, 10).balance, penalty, 'dark modules: ' + count);
  }
});

test('Table C.1 format words: both copies in manual coordinates; fixed dark outside them', () => {
  const controls = [[1,'L',0,0x77c4], [2,'M',0,0x5412], [7,'M',5,0x40ce]];
  for (const [v,e,m,word] of controls) {
    const n = 4 * v + 17, grid = buildMatrix(v, e, new Uint8Array(dataCodewords(v, e)), m).modules;
    const bit = (x, y) => grid[y * n + x];
    // Walk high-to-low for one copy (left to right, then upward).
    const a = [...[0,1,2,3,4,5,7].map(x => bit(x, 8)), ...[8,7,5,4,3,2,1,0].map(y => bit(8,y))];
    const b = [...Array.from({ length: 7 }, (_, j) => bit(8,n-1-j)), ...Array.from({ length: 8 }, (_, j) => bit(n-8+j,8))];
    strictEqual(parseInt(a.join(''), 2), word);
    strictEqual(parseInt(b.join(''), 2), word);
    strictEqual(bit(8, n-8), 1);
  }
});

test('Table D.1 version words in both rectangles and E.1 special V32 alignment grid', () => {
  for (const [v,word] of [[7,0x07c94], [32,0x209d5], [40,0x28c69]]) {
    const n = 4*v+17, grid = buildMatrix(v,'L',new Uint8Array(dataCodewords(v,'L')),4).modules;
    const bit = (x, y) => grid[y*n+x];
    const a = [], b = [];
    for (let row = 5; row >= 0; row--) for (let col = n-9; col >= n-11; col--) {
      a.push(bit(col,row));
      b.push(bit(row,col));
    }
    strictEqual(parseInt(a.join(''), 2), word);
    strictEqual(parseInt(b.join(''), 2), word);
    if (v !== 32) continue;
    const axes = [6,34,60,86,112,138];
    for (const x of axes) for (const y of axes) {
      if ((x === 6 && (y === 6 || y === 138)) || (x === 138 && y === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        strictEqual(bit(x+dx,y+dy), Number(Math.max(Math.abs(dx),Math.abs(dy)) !== 1));
      }
    }
  }
});

test('V2: all seven final remainder cells are zero before masking, including non-toggled cells', () => {
  const cells = [[0,13],[1,14],[0,14],[1,15],[0,15],[1,16],[0,16]];
  for (const mask of [0,5]) {
    const grid = buildMatrix(2,'Q',new Uint8Array(dataCodewords(2,'Q')).fill(0xff),mask).modules;
    for (const [x,y] of cells) {
      const flipped = mask === 0 ? (x+y)%2 === 0 : (x*y)%2 + (x*y)%3 === 0;
      strictEqual(grid[25*y+x], Number(flipped));
    }
  }
});

test('argument errors are explicit and symbols cannot mutate the cached placement plan', () => {
  for (const bad of [0,41,NaN,'1',1.25,null]) throws(() => dataCodewords(bad, 'M'), RangeError);
  for (const bad of ['','m','LL','toString',null,1]) throws(() => dataCodewords(1, bad), RangeError);
  for (const bad of [true,'2',-1,8,2.1,NaN]) throws(() => buildMatrix(1,'M',WORKED_DATA,bad), RangeError);
  for (const bad of [null,Array(16).fill(0),new Uint16Array(16)]) throws(() => buildMatrix(1,'M',bad), TypeError);
  throws(() => matrixPenaltyParts(new Uint8Array(2), 1), RangeError);
  throws(() => matrixPenaltyParts(Uint8Array.of(9), 1), RangeError);
  throws(() => matrixPenaltyParts([], 1), TypeError);
  for (const side of [0,178,NaN]) throws(() => matrixPenaltyParts(new Uint8Array(), side), RangeError);
  throws(() => buildMatrix(1, 'M', new Uint8Array(15)), RangeError);
  throws(() => buildMatrix(1, 'M', new Uint8Array(17)), RangeError);
  const a = buildMatrix(1,'M',WORKED_DATA,2).modules;
  const correct = a.slice();
  a.fill(2);
  deepStrictEqual(buildMatrix(1,'M',WORKED_DATA,2).modules, correct);
});
