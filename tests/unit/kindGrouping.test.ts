import { describe, expect, it } from "vitest";
import {
  charactersPerPane,
  columnsOf,
  defaultCapacity,
  planByCapacity,
  workspaceName,
  type KindTab,
} from "../../src/components/layout/kindGrouping";
import { digest, kindCases } from "./helpers/kindGroupingCases";

/** Answers of the design's reference function for kindCases(500). */
const EXPECTED = `
fa2ad123 bf9bdf8d 97bb7a6c 9ff6c4d5 bda221a2 f17b980c 3213fd25 f2275c2b 7d614eb9 71d74599
249de67d 66898b57 f00b49fc 582cab1c d8b9dfd2 9d46276e 87c5e220 3a76def0 0bbff3f4 19a2fa79
d7050900 b00d1027 9bac47f2 e8f6d45c 810b8cd3 e92ccb99 0f7c6dc2 4035e60e 8ef335bf 822c9992
9dd5115f 956dff6f cd15eafd a135277d 02ccc956 79d8667a 85c7d832 8bc688cb d5f3ba51 fcdb6d68
d66eecf1 201405f9 340873af 814329ad dd5b1981 fac48b90 4cc54c2c d22e6497 18e460bf 4cbfeedf
db8352e6 9573a8de 93e2667c 0bcd6f1b 50dcea0b b186b8ff 385b8987 9e2eeefd 403ba1d8 a7357d78
be2e6c23 01b53990 1c5afcf5 dee5dbe9 e79ab8dc a9b3d9b0 34bfafd3 518c13f9 099ecb5b c11cbe72
29a71b7a a2b8012d 7592d019 2b5ffc69 75407210 d53f0ade 7e2382f3 e5c4a34c fe1a38d3 df398be1
0ecf2c28 344e544f 44852544 162bbd90 47c67ae3 becffae4 c4276b15 4d44e7d6 28999ebc 3fa3b0bb
f4c9df6d e8ca1ba7 9d1987c8 8b951954 1a075f99 a7ee0496 b06ca77c 37cd4de6 a9a89d0a d02bd465
e9573c5d 9c07fc1c 1c13db1f 3c868313 ae63ff2f cbac66c9 feeceb44 984496c7 8b405f01 8988d183
181eccf9 1fc42e0c 792aca9e b4bd5d4b f52f3999 aceeebfc 32856559 7d8bfa18 7212dd53 b371c5c0
c787ac92 e41d8a44 791e99f2 b9ac94e0 f70b53a7 da43d678 54054ca9 2a3552ac fe4b460a 71d06757
18f2c049 89c198cf 7c0709e7 aa5ac930 d937f56b 69e3cfb6 050df202 387aba12 58015293 5965e7e9
061d5278 e11067f4 18944148 987994c6 c0bfa40b 2bc0d3c1 97f08fdd 5e7bc2df 37e6fb0d 59dba554
725ab114 1d9f0619 22a75dd7 2577c620 4b0187fc 7b05869b f56807f2 a6e3b117 810cec05 6471c912
84bc3ca3 a56f07a2 3e300ae0 24e49d01 cf9ee52d 197c7458 23d41239 cbaae0eb d521a613 1314aebb
76ba6811 3dcd0eb3 7b58d4c3 3adf9a01 49f116ec 77b2de94 27cd4937 4373faa1 3f8699bd fbbfbc73
9b13d701 43a570f6 a74bdaf9 fec5ae3e e55164ff 69455dc8 fa18bf71 5acf5f04 10225dac 70a73c0b
c336b556 eff3d2b6 eeb1ff29 9cb0f25b 6f53ea12 9769e716 eb5292f7 3df9000b e47c5fa5 b7d039e5
43703787 b52166ed 783358dd 5acb26c9 4ce3e5d5 41703c6d 7df91922 af2f9612 9fbb3a09 71455553
bf2d9819 79425cb2 d4d37177 af5a3a64 e8a00566 3d2072d1 c07a688f c1c2df9d 80918c8e 99785bad
7e46eba0 eb7292cc 56cb12c7 d2b966d7 6e7a7acb caeea9fd 4177b542 48388da7 fe4462c5 260d4467
6552a457 de6918eb 634897e6 ab6185ab 84a322fd 6b3b8273 dfbb53b0 57d2b393 c7cfdaca 72b9f80b
ee84f857 b3ad7b48 1d182687 6b3c4e9d f09cebcc 78f873e4 9dc9cae7 c1947930 f51f8d98 4641c6b2
467061da 481e15b7 09c87f87 0b132ca2 3c28c046 6cc4fbcf 2e643989 0cc55459 4c747127 9211dd64
996eb3c3 caa75c9f 1913762c 8c404d26 6f484adf 1a51b18c 8a8f6ca5 3dd7958f ef7984a3 d0e04566
03802e95 d3f38701 92deeea1 fe11c5dd 4c3c77db face4fa7 54beb192 c8397efd 4da01834 731b4f9d
bb186c07 ddbf4913 71450131 28aaac56 bcb2d031 d67694e7 38174f94 7005b9c7 b28de5dc 663da9fd
b36a379b f91c86c2 0ffbea7c 358f0fc0 379df6e9 c8dd49d6 bd348702 55ea0fe1 041085b7 c986ae28
4459bf04 79319478 73e041ae 0d067921 eaab6b2e cf1d06ff 47627f1d 3ec3a2f5 91d58410 727020da
e025365b 87882c44 0bddabf7 f67f306b 12c54e02 e82c7a7c d8d30724 aa3c01ab 4f3ecfe1 122f5f03
b6324c49 0cd1a6f2 9ddffc14 0d2925e5 69833011 9b13923a 6c880df3 8c38cd20 a258589e 71d89e68
ef6fa848 dc2634a4 16fec074 f5c9690c b1fe5e3e f8d5445d c82d0bb2 778e51a5 1732bdf2 c369fcb0
0f18f123 75e4491c b9626d20 6166fee3 2aa04bf2 e5adbbc1 33fe2e7a 6b0fcbf1 d71918bb e467a8d7
481452b6 fe8e1d7f bec0d17a 20cb2064 56531691 be6746c8 7c342c47 0f1d2cf0 15de9526 e212099d
10715f55 988a2004 ab0b8dd7 fc53d7c6 6216329d 400031fa 1bb104c6 49195276 3b02fda5 b5f23dba
cc04dca8 b6da3567 40ab95d5 8ff18cd7 f60e2908 a106cf5b 6d5da914 308ee05c fb8313d1 0ffe6a26
cbab0bba f78fa08e ade1a7d8 ef04cbeb 21c34912 dfbc40b8 9a9caa40 92508a35 dae1cbb1 49a4880a
87966f04 dee513b0 668318c6 6b5ef1c9 cf18c2d1 2e0946cf 58ddd96d e037ebfa fde2a378 7dba1ccc
fe276181 cb266c36 d83b0580 a0a353b9 a3c8a63e 3a0e28f4 1af63fb2 acb7ff8e 38722ae8 b6648ab9
05bfad9a 64add17c 57191246 2f6a1e55 59a15a60 5d24efe3 4d3be25b b2dd5169 7eacdd89 b2c5a6ac
b710ec07 236efe96 08dc9b6e 640f48d9 952bcda9 c73d0ae6 df7938ec f9f50436 34ea5e90 828e753b
b0ee7010 789f0272 dcdf75c5 fe6edea7 b82fa1d1 4265fa93 6418e132 cb0a7cdb 6f16cc23 7f5f29de
e98779ec 251de958 b7e66339 2812ccf4 09ddee9b 8d2c9922 b5d407b1 8824ff45 10ed4d64 23c8335e
e186d405 0987abba 9032a8bb a9b078fd 9a33ebfe 5e2564c5 8422c65e 72f832e7 eaef656a d023a33a
1ad5e872 e0c53c6c e4a0f599 0652ff55 70ca3193 8d492575 dc92411b 20d6ecc3 4339ad9a c7f5e0f6
7fb39dc3 632337cd 1aad32dd 78ff1874 91fdfbf3 95842ecf ce51afaf 435e1886 83f85468 4a0fbff6
e8f5caa6 5a9ae985 33808a2d 3ba6a195 ae9715b5 d72b694b 1274214d 0f22cb12 2f188339 85fa8295
5b78d1b0 16c03937 2724e24a 8133ee13 fc8007f2 3bd0eb4e b015bd56 fa5d3e0e a3d06ff9 27294375
`.trim().split(/\s+/);

const tab = (id: string, project: string, attribute: string, more: Partial<KindTab> = {}): KindTab => ({
  id, name: id, project, attribute, human: true, workspace: "w1", column: 0, front: true, type: "terminal", parent: "", ...more,
});
const many = (n: number, project: string, attribute: string, more: Partial<KindTab> = {}) =>
  Array.from({ length: n }, (_, i) => tab(`${more.workspace ?? ""}${project}${i}`, project, attribute, more));
const spaces = (tabs: KindTab[], capacity: number, manual: Record<string, string> = {}) =>
  planByCapacity(tabs, capacity, manual).plans[0].workspaces;
const names = (tabs: KindTab[], capacity: number, manual: Record<string, string> = {}) =>
  spaces(tabs, capacity, manual).map((space) => space.name);

describe("kind grouping: the reference cases", () => {
  it("answers like the reference function on 500 made-up layouts", () => {
    const got = kindCases(500).map(({ tabs, capacity, manual }) => digest(planByCapacity(tabs, capacity, manual)));
    expect(got).toEqual(EXPECTED);
  });

  it("never loses or doubles a tab, and keeps every conversation a person talks with in front", () => {
    for (const { tabs, capacity, manual } of kindCases(500)) {
      for (const plan of planByCapacity(tabs, capacity, manual).plans) {
        const kept = new Set(plan.workspaces.filter((space) => space.keep).map((space) => space.from));
        const moved = plan.workspaces.filter((space) => !space.keep);
        const front = moved.flatMap((space) => space.front);
        const seen = [...front, ...moved.flatMap((space) => Object.values(space.back).flat())];
        const real = tabs.filter((item) => item.type !== "launcher" && !kept.has(item.workspace));
        expect(seen.sort()).toEqual(real.map((item) => item.id).sort());
        for (const item of real) if (item.type === "terminal" && item.human) expect(front).toContain(item.id);
      }
    }
  });
});

describe("kind grouping: written scenes", () => {
  it("splits one large project into numbered workspaces", () => {
    expect(names(many(25, "ひかりスタ", "編集・制作"), 6))
      .toEqual(["ひかりスタ", "ひかりスタ 2", "ひかりスタ 3", "ひかりスタ 4", "ひかりスタ 5"]);
  });

  it("puts different work together while it fits, and apart by project when it does not", () => {
    const tabs = [...many(3, "ひかりスタ", "編集・制作"), ...many(3, "タブアプリ", "アプリ・開発")];
    expect(spaces(tabs, 8)).toHaveLength(1);
    expect(names([...many(5, "ひかりスタ", "編集・制作"), ...many(5, "タブアプリ", "アプリ・開発")], 8))
      .toEqual(["ひかりスタ", "タブアプリ"]);
  });

  it("puts a child no person wrote to behind its parent, and a grandchild behind the same tab", () => {
    const family = [
      tab("親", "タブアプリ", "アプリ・開発"),
      tab("子", "タブアプリ", "アプリ・開発", { human: false, parent: "親" }),
      tab("孫", "北斗学院", "編集・制作", { human: false, parent: "子" }),
    ];
    expect(spaces(family, 8)[0]).toEqual({ from: "w1", name: "タブアプリ", front: ["親"], back: { 親: ["子", "孫"] } });
  });

  it("closes empty launch menus and keeps a page behind the conversation it sits with", () => {
    const tabs = [
      tab("会話", "北斗学院", "編集・制作"),
      tab("資料", "", "不明", { type: "browser", front: false }),
      tab("空", "", "不明", { type: "launcher", front: false }),
      tab("書きかけ", "", "不明", { type: "launcher", front: false, draft: true }),
    ];
    const plan = planByCapacity(tabs, 8).plans[0];
    expect(plan.close).toEqual(["空"]);
    expect(plan.workspaces[0].back).toEqual({ 会話: ["資料"] });
  });

  it("leaves a pinned tab in its workspace, counted in the number", () => {
    const tabs = [tab("固定", "北斗学院", "編集・制作", { workspace: "w2", pinned: true }), ...many(3, "タブアプリ", "アプリ・開発")];
    expect(spaces(tabs, 4).map((space) => [space.from, space.front]))
      .toEqual([["w2", ["固定", "タブアプリ0", "タブアプリ1", "タブアプリ2"]]]);
  });

  it("offers to keep named workspaces only when there is one, and leaves their launch menus", () => {
    const tabs = [
      ...many(3, "ひかりスタ", "編集・制作"),
      tab("空", "", "不明", { type: "launcher", front: false }),
      ...many(3, "タブアプリ", "アプリ・開発", { workspace: "w2" }),
      tab("空2", "", "不明", { type: "launcher", front: false, workspace: "w2" }),
    ];
    const { plans } = planByCapacity(tabs, 8, { w1: "今週の納品" });
    expect(plans.map((plan) => [plan.key, plan.workspaces.map((space) => space.name)]))
      .toEqual([["kind", ["今週の納品"]], ["keep_named", ["今週の納品", "タブアプリ"]]]);
    expect(plans[0].close).toEqual(["空", "空2"]);
    expect(plans[1].close).toEqual(["空2"]);
    expect(plans[1].workspaces[0]).toMatchObject({ from: "w1", keep: true, front: [] });
    expect(planByCapacity(tabs, 8).plans.map((plan) => plan.key)).toEqual(["kind"]);
  });

  it("leaves out the keep plan when it would neither move nor close anything", () => {
    expect(planByCapacity(many(3, "ひかりスタ", "編集・制作"), 8, { w1: "今週の納品" }).plans.map((plan) => plan.key))
      .toEqual(["kind"]);
  });

  it("offers fewer workspaces only when there are fewer", () => {
    for (const { tabs, capacity, manual } of kindCases(500)) {
      const { plans } = planByCapacity(tabs, capacity, manual);
      const fewer = plans.find((plan) => plan.key === "fewer");
      if (fewer) expect(fewer.workspaces.length).toBeLessThan(plans[0].workspaces.length);
    }
  });

  it("counts a workspace kept by a draft before offering fewer workspaces", () => {
    const tabs = [
      ...many(2, "ひかりスタ", "編集・制作"),
      ...many(2, "北斗学院", "編集・制作", { workspace: "w2" }),
      tab("左", "アプリ", "アプリ・開発", { workspace: "w3" }),
      tab("右", "サイト", "アプリ・開発", { workspace: "w3", column: 1 }),
    ];
    const keys = () => planByCapacity(tabs, 3).plans.map((plan) => plan.key);
    expect(keys()).toEqual(["kind", "fewer"]);
    tabs.push(tab("書きかけ", "", "不明", { type: "launcher", workspace: "w3", column: 2, draft: true }));
    expect(keys()).toEqual(["kind"]);
  });

  it("has no plan when there is nothing but launch menus", () => {
    expect(planByCapacity([tab("空", "", "不明", { type: "launcher" })], 4)).toEqual({ front: 0, minimum: 0, plans: [] });
  });

  it("still makes a plan when only children of closed tabs are left", () => {
    const orphans = [
      tab("子1", "北斗学院", "編集・制作", { human: false, parent: "閉じた親", front: false }),
      tab("子2", "北斗学院", "編集・制作", { human: false, parent: "閉じた親" }),
    ];
    expect(spaces(orphans, 8)[0]).toMatchObject({ front: ["子2"], back: { 子2: ["子1"] } });
    const hidden = orphans.map((item) => ({ ...item, front: false }));
    const menu = tab("起動", "", "不明", { type: "launcher", active: true });
    expect(planByCapacity([menu, ...hidden], 8).plans).toEqual([]);
    // The same situation for the tabs outside a named workspace.
    const tabs = [
      tab("親", "タブアプリ", "アプリ・開発"),
      tab("子", "タブアプリ", "アプリ・開発", { human: false, parent: "親", workspace: "w2" }),
    ];
    const kept = planByCapacity(tabs, 8, { w1: "今週の納品" }).plans.find((plan) => plan.key === "keep_named")!;
    expect(kept.workspaces[1].front).toEqual(["子"]);
  });

  it("keeps a child with its parent when both go behind", () => {
    const tabs = [
      tab("A", "ひかりスタ", "編集・制作"),
      tab("B", "タブアプリ", "アプリ・開発", { column: 1 }),
      tab("親", "ひかりスタ", "編集・制作", { human: false, parent: "閉じた親", front: false, column: 0 }),
      tab("子", "タブアプリ", "アプリ・開発", { human: false, parent: "親", front: false, column: 1 }),
    ];
    const [space] = spaces(tabs, 8);
    expect(space.back).toEqual({ A: ["親", "子"] });
  });

  it("numbers equal names in the order the workspaces are listed", () => {
    // Most of the project is in the second workspace, but the first one is listed above it.
    const tabs = [
      ...many(3, "ひかりスタ", "編集・制作"),
      ...many(4, "ひかりスタ", "編集・制作", { workspace: "w2" }),
      ...many(4, "ひかりスタ", "編集・制作", { workspace: "w3" }),
    ];
    const plan = spaces(tabs, 4);
    expect(plan.map(({ from, name }) => [from, name]).sort()).toEqual([["w1", "ひかりスタ"], ["w2", "ひかりスタ 2"], ["w3", "ひかりスタ 3"]]);
  });

  it("gives the number to the automatic name, not to the name the user gave", () => {
    const tabs = [...many(5, "ひかりスタ", "編集・制作"), ...many(2, "タブアプリ", "アプリ・開発", { workspace: "w2" })];
    expect(names(tabs, 5, { w2: "ひかりスタ" })).toEqual(["ひかりスタ 2", "ひかりスタ"]);
  });

  it("carries a name over only while every tab the workspace shows now stays there", () => {
    const three = [...many(3, "ひかりスタ", "編集・制作"), ...many(3, "タブアプリ", "アプリ・開発")];
    expect(names(three, 4, { w1: "今週の納品" })).toEqual(["ひかりスタ", "タブアプリ"]);
    // A tab behind leaving does not drop the name.
    const behind = [
      ...many(3, "ひかりスタ", "編集・制作"),
      tab("裏", "タブアプリ", "アプリ・開発", { human: true, front: false }),
      ...many(3, "タブアプリ", "アプリ・開発", { workspace: "w2" }),
    ];
    expect(names(behind, 4, { w1: "今週の納品" })[0]).toBe("今週の納品");
  });

  it("does not take the name of a workspace that stays behind", () => {
    const tabs = [
      ...many(2, "ひかりスタ", "編集・制作"),
      tab("書きかけ", "", "不明", { type: "launcher", workspace: "w2", draft: true }),
    ];
    const all = { w1: "1", w2: "ひかりスタ" };
    expect(planByCapacity(tabs, 8, {}, all).plans[0].workspaces[0].name).toBe("ひかりスタ 2");
    expect(planByCapacity(tabs, 8, {}, { w1: "1", w3: "ひかりスタ" }).plans[0].workspaces[0].name).toBe("ひかりスタ 2");
  });

  it("cuts automatic names to 20 characters and never cuts a name the user gave", () => {
    const long = "とても長い案件の名前をつけた場合の確かめ用の文字列";
    expect([...workspaceName([tab("a", long, "編集・制作")])]).toHaveLength(20);
    const split = names(many(4, long, "編集・制作"), 2);
    expect(split.map((name) => [...name].length)).toEqual([20, 20]);
    expect(split[1].endsWith(" 2")).toBe(true);
    expect(names(many(2, "北斗学院", "編集・制作"), 8, { w1: long })).toEqual([long]);
  });

  it("chooses the first number from the width of 80 characters", () => {
    expect([defaultCapacity(3440 - 275, 5), defaultCapacity(2048 - 275, 5), defaultCapacity(300, 5), defaultCapacity(9000, 5)])
      .toEqual([8, 4, 1, 10]);
    expect(charactersPerPane(3165, 5, 8)).toBe(79);
  });

  it("fills the top row first when there are two", () => {
    expect(columnsOf([1, 2, 3, 4, 5, 6, 7], 2)).toEqual([[1, 5], [2, 6], [3, 7], [4]]);
  });

  it("takes 1 to 10", () => {
    for (const wrong of [0, 11, 2.5]) expect(() => planByCapacity([], wrong)).toThrow();
  });
});
