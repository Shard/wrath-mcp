/**
 * The auction house against a stub that answers as module/PROTOCOL.md's
 * tables say: what each call sends, the rows it answers, the refusals in
 * words (the server's codes, its silence, and the checks made before
 * anything is sent) and the auction mails. Names, ids and prices are
 * invented.
 */
import { describe, expect, test } from "bun:test";

import { connect, type WrathClient } from "../src/client";
import { auctionDeposit, auctionMailOf, auctionMailText } from "../src/state";
import {
  BACKPACK_SLOT,
  CREATURE_GUID,
  creatureCreate,
  creatureQuery,
  frames,
  inventorySlot,
  ITEM_ENTRY,
  ITEM_GUID,
  itemCreate,
  itemQuery,
  loginSequence,
  SELF_GUID,
  selfArrived,
  selfCreate,
  selfProgress,
} from "./fixtures";
import { type RecordedAction, startStub, type StubServer } from "./server";

const TS = 1_700_000_000_000;
const AT_CREATURE = { x: -1202, y: 980, z: 42 };
const LOGIN_POS = { x: -1234.5, y: 987.25, z: 42.125 };
const SELLER = "9";

let seq = 1000;
const frame = (opcode: string, data: unknown) => {
  seq++;
  return JSON.stringify({ seq, opcode, opcodeId: 0x100, ts: TS + seq, data });
};
const le = (n: bigint, bytes: number): string => Array.from({ length: bytes }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn).toString(16).padStart(2, "0")).join("");
const u8 = (n: number) => le(BigInt(n), 1);
const u32 = (n: number) => le(BigInt(n), 4);
const guid = (g: string) => le(BigInt(g), 8);

const auction = (auctionId: number, over: Record<string, unknown> = {}) => ({
  auctionId,
  itemId: ITEM_ENTRY,
  count: 2,
  ownerGuid: SELLER,
  startBid: 100,
  minIncrement: 0,
  buyout: 0,
  timeLeftMs: 7_199_000,
  bidderGuid: "0",
  bid: 0,
  ...over,
});
const list = (auctions: unknown[], total = auctions.length) => ({ count: auctions.length, total, searchDelayMs: 0, truncated: false, auctions });

type Answers = Record<string, () => readonly string[]>;
const HELLO: Answers = {
  MSG_AUCTION_HELLO: () => [frame("MSG_AUCTION_HELLO", { guid: CREATURE_GUID, houseId: 2, enabled: true, depositPercent: 5, cutPercent: 5 })],
  CMSG_NAME_QUERY: () => [frame("SMSG_NAME_QUERY_RESPONSE", { guid: Number(SELLER), found: true, name: "Ordrick" })],
};
const verdict = (action: number, error: number, auctionId = 0) => () => [frame("SMSG_AUCTION_COMMAND_RESULT", { auctionId, action, error })];
const lists = (auctions: unknown[], total?: number) => () => [frame("SMSG_AUCTION_LIST_RESULT", list(auctions, total))];

async function atHouse(answers: Answers, run: (client: WrathClient, stub: StubServer, sent: (opcode: string) => string[]) => Promise<void>): Promise<void> {
  const all = { ...HELLO, ...answers };
  const stub = startStub({
    onConnect: () => frames([...loginSequence, selfCreate, creatureCreate, creatureQuery, selfArrived(20, AT_CREATURE), selfProgress, inventorySlot, itemCreate, itemQuery]),
    rawAnswer: (a: RecordedAction) => all[String(a.opcode)]?.(),
  });
  const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
  try {
    await client.createSession({ character: "Fenwick" });
    await client.events.waitForOpcode("SMSG_ITEM_QUERY_SINGLE_RESPONSE", { timeout: 2000 });
    await client.openAuctionHouse(CREATURE_GUID, { timeout: 2000 });
    await run(client, stub, (opcode) => stub.actions.filter((a) => a.opcode === opcode).map((a) => String(a.payload)));
  } finally {
    client.close();
    await stub.stop();
  }
}

describe("lists", () => {
  test("openAuctionHouse names the house; a search sends the client's packet and answers named rows, cheapest first", async () => {
    const rows = [
      auction(12, { buyout: 900, suffixName: "of the Vole", enchants: [{ slot: 7, enchantId: 1, text: "+2 Pluck" }] }),
      auction(11, { buyout: 500, bid: 150, minIncrement: 7, bidderGuid: SELF_GUID }),
    ];
    await atHouse({ CMSG_AUCTION_LIST_ITEMS: lists(rows) }, async (client, _stub, sent) => {
      expect(client.state.auctionHouse()).toMatchObject({ guid: CREATURE_GUID, house: "alliance", depositPercent: 5, cutPercent: 5, notices: [] });
      const got = await client.searchAuctions({ name: " charm ", minLevel: 5, maxLevel: 9, class: 4, quality: 2, usable: true });
      expect(got).toEqual({
        ok: true,
        status: "listed",
        total: 2,
        nextOffset: undefined,
        auctions: [
          { auctionId: 11, itemId: ITEM_ENTRY, name: "Gritstone Charm", count: 2, quality: 1, requiredLevel: undefined, bid: 150, minBid: 157, buyout: 500, minutesLeft: 119, sellerGuid: SELLER, sellerName: "Ordrick", mine: false, winning: true },
          { auctionId: 12, itemId: ITEM_ENTRY, name: "Gritstone Charm of the Vole", count: 2, quality: 1, requiredLevel: undefined, bid: undefined, minBid: 100, buyout: 900, minutesLeft: 119, sellerGuid: SELLER, sellerName: "Ordrick", mine: false, winning: false, enchants: ["+2 Pluck"] },
        ],
      });
      const any = "ffffffff";
      expect(sent("CMSG_AUCTION_LIST_ITEMS")).toEqual([
        guid(CREATURE_GUID) + u32(0) + "636861726d00" + u8(5) + u8(9) + any + u32(4) + any + u32(2) + u8(1) + u8(0) + u8(1) + u8(10) + u8(1),
      ]);
    });
  });

  test("a page of many is the server's order and carries the next offset; each sort asks for its own direction", async () => {
    await atHouse({ CMSG_AUCTION_LIST_ITEMS: lists([auction(3, { buyout: 9 }), auction(4, { buyout: 1 })], 51) }, async (client, _stub, sent) => {
      const got = await client.searchAuctions({ offset: 40 });
      expect(got.ok && [got.auctions.map((a) => a.auctionId), got.nextOffset]).toEqual([[3, 4], 42]);
      await client.searchAuctions({ sort: "name" });
      await client.searchAuctions({ sort: "timeLeft", descending: true });
      expect(sent("CMSG_AUCTION_LIST_ITEMS").map((p) => p.slice(-4))).toEqual([u8(10) + u8(1), u8(5) + u8(0), u8(3) + u8(0)]);
    });
  });

  test("arguments the server would misread are said, with nothing sent", async () => {
    await atHouse({}, async (client, _stub, sent) => {
      await expect(client.searchAuctions({ sort: "price" as never })).rejects.toThrow('sort "price" is not one of buyout, bid');
      await expect(client.searchAuctions({ maxLevel: 10 })).rejects.toThrow("maxLevel only beside a minLevel");
      await expect(client.postAuction("Gritstone Charm", { bid: 10, hours: 6 as never })).rejects.toThrow("12, 24 or 48 hours");
      await expect(client.postAuction("Gritstone Charm", { bid: 10, buyout: 5 })).rejects.toThrow("buyout 5 is not a price at or above the bid of 10");
      await expect(client.bidAuction(1, 0.5)).rejects.toThrow("whole copper");
      expect(sent("CMSG_AUCTION_LIST_ITEMS")).toEqual([]);
      expect(sent("CMSG_AUCTION_SELL_ITEM")).toEqual([]);
    });
  });

  test("an outbid notice is kept, its auction asked for by myBids, and a row the server repeats is listed once", async () => {
    const twice = auction(11, { bid: 200, minIncrement: 10, bidderGuid: SELLER });
    await atHouse({ CMSG_AUCTION_LIST_BIDDER_ITEMS: () => [frame("SMSG_AUCTION_BIDDER_LIST_RESULT", list([twice, twice], 2))] }, async (client, stub, sent) => {
      stub.push(frame("SMSG_AUCTION_BIDDER_NOTIFICATION", { houseId: 2, auctionId: 11, bidderGuid: SELLER, bid: 200, minIncrement: 10, itemId: ITEM_ENTRY }));
      stub.push(frame("SMSG_AUCTION_BIDDER_NOTIFICATION", { houseId: 2, auctionId: 13, bidderGuid: SELF_GUID, bid: 0, minIncrement: 0, itemId: ITEM_ENTRY }));
      stub.push(frame("SMSG_AUCTION_OWNER_NOTIFICATION", { auctionId: 14, bid: 700, itemId: ITEM_ENTRY }));
      stub.push(frame("SMSG_AUCTION_OWNER_NOTIFICATION", { auctionId: 15, bid: 0, itemId: ITEM_ENTRY }));
      await client.events.waitFor((e) => e.seq === seq, { timeout: 2000 });
      expect(client.state.auctionHouse()!.notices.map((n) => [n.kind, n.auctionId, n.name, n.bid])).toEqual([
        ["outbid", 11, "Gritstone Charm", 200],
        ["won", 13, "Gritstone Charm", undefined],
        ["sold", 14, "Gritstone Charm", 700],
        ["expired", 15, "Gritstone Charm", undefined],
      ]);
      const got = await client.myBids();
      expect(got.ok && [got.total, got.auctions.map((a) => [a.auctionId, a.minBid, a.winning])]).toEqual([1, [[11, 210, false]]]);
      expect(sent("CMSG_AUCTION_LIST_BIDDER_ITEMS")).toEqual([guid(CREATURE_GUID) + u32(0) + u32(1) + u32(11)]);
    });
  });
});

describe("post, bid, buy out, cancel", () => {
  test("postAuction by name posts the whole stack for 24 hours and says the deposit", async () => {
    await atHouse({ CMSG_AUCTION_SELL_ITEM: verdict(0, 0, 77) }, async (client, _stub, sent) => {
      // 5 x 40 copper at 15% per 12 hours is 60, under the least deposit.
      expect(await client.postAuction("gritstone charm", { bid: 300 })).toEqual({ ok: true, status: "posted", auctionId: 77, deposit: 100 });
      expect(await client.postAuction({ bag: 255, slot: BACKPACK_SLOT }, { bid: 300, buyout: 400, count: 2, hours: 48 })).toMatchObject({ ok: true });
      const one = (count: number, buyout: number, minutes: number) => guid(CREATURE_GUID) + u32(1) + guid(ITEM_GUID) + u32(count) + u32(300) + u32(buyout) + u32(minutes);
      expect(sent("CMSG_AUCTION_SELL_ITEM")).toEqual([one(5, 0, 1440), one(2, 400, 2880)]);
      expect(await client.postAuction("Thunder Spoon", { bid: 1 })).toMatchObject({ ok: false, status: "no_item" });
      expect(await client.postAuction("gritstone charm", { bid: 1, count: 6 })).toMatchObject({ ok: false, status: "no_item", hint: expect.stringContaining("not 1 to 5") });
      expect(sent("CMSG_AUCTION_SELL_ITEM").length).toBe(2);
    });
    expect(auctionDeposit(4000, 5, 48, 5)).toBe(12_000);
  });

  test("the server's codes come back in words", async () => {
    let error = 2;
    await atHouse({ CMSG_AUCTION_SELL_ITEM: () => verdict(0, error)(), CMSG_AUCTION_REMOVE_ITEM: verdict(1, 2) }, async (client) => {
      const post = () => client.postAuction("gritstone charm", { bid: 300 });
      expect(await post()).toMatchObject({ ok: false, status: "refused", error: 2, hint: expect.stringContaining("cannot be auctioned (soulbound") });
      error = 3;
      expect(await post()).toMatchObject({ error: 3, hint: expect.stringContaining("not enough money for the deposit of 100 copper") });
      error = 99;
      expect(await post()).toMatchObject({ error: 99, hint: expect.stringContaining("auction error 99") });
      expect(await client.cancelAuction(5)).toMatchObject({ ok: false, status: "refused", error: 2, hint: expect.stringContaining("not an auction of yours") });
      expect(client.drainActionHints().map((h) => `${h.action}:${h.status}`)).toEqual(["postAuction:refused", "cancelAuction:refused"]);
    });
  });

  test("a bid the server would drop is refused here; its silence is an answer in words", async () => {
    const rows = [auction(11, { buyout: 500, bid: 150, minIncrement: 7, bidderGuid: SELLER }), auction(12, { buyout: 50_000 }), auction(13)];
    let answers = true;
    await atHouse({ CMSG_AUCTION_LIST_ITEMS: lists(rows), CMSG_AUCTION_PLACE_BID: () => (answers ? verdict(2, 0, 11)() : []) }, async (client, _stub, sent) => {
      expect(await client.buyoutAuction(11)).toMatchObject({ ok: false, status: "not_listed" });
      await client.searchAuctions();
      expect(await client.bidAuction(11, 156)).toEqual({ ok: false, status: "bid_too_low", hint: "156 copper is under the least bid on auction 11, 157" });
      expect(await client.buyoutAuction(12)).toEqual({ ok: false, status: "not_enough_money", hint: "you have 12345 copper and this needs 50000" });
      expect(await client.buyoutAuction(13)).toMatchObject({ ok: false, status: "no_buyout", hint: expect.stringContaining("bidAuction(13, 100)") });
      expect(sent("CMSG_AUCTION_PLACE_BID")).toEqual([]);

      expect(await client.bidAuction(11, 157)).toEqual({ ok: true, status: "bid", auctionId: 11 });
      expect(await client.buyoutAuction(11)).toEqual({ ok: true, status: "bought", auctionId: 11 });
      expect(sent("CMSG_AUCTION_PLACE_BID")).toEqual([157, 500].map((c) => guid(CREATURE_GUID) + u32(11) + u32(c)));

      answers = false;
      const quiet = await client.bidAuction(11, 200, { timeout: 60 });
      expect(quiet).toMatchObject({ ok: false, status: "no_answer", hint: expect.stringContaining("someone has bid more since you listed it") });
    });
  });

  test("bids sent together are answered one by one: the one the server dropped does not take the other's ok", async () => {
    const rows = [auction(11, { buyout: 500 }), auction(12, { buyout: 600 })];
    let bids = 0;
    // The first bid is dropped, the second bought.
    await atHouse({ CMSG_AUCTION_LIST_ITEMS: lists(rows), CMSG_AUCTION_PLACE_BID: () => (++bids === 2 ? verdict(2, 0, 12)() : []) }, async (client) => {
      await client.searchAuctions();
      const [first, second] = await Promise.all([client.buyoutAuction(11, { timeout: 60 }), client.buyoutAuction(12, { timeout: 500 })]);
      expect(first).toMatchObject({ ok: false, status: "no_answer" });
      expect(second).toEqual({ ok: true, status: "bought", auctionId: 12 });
    });
  });

  test("an ok for another auction is not this bid's, and posts sent together each get their own id", async () => {
    let id = 70;
    await atHouse({ CMSG_AUCTION_PLACE_BID: verdict(2, 0, 99), CMSG_AUCTION_SELL_ITEM: () => verdict(0, 0, ++id)() }, async (client) => {
      expect(await client.bidAuction(11, 200, { timeout: 60 })).toMatchObject({ ok: false, status: "no_answer" });
      const posted = await Promise.all([1, 2].map((count) => client.postAuction("gritstone charm", { bid: 5, count })));
      expect(posted.map((p) => p.ok && p.auctionId)).toEqual([71, 72]);
    });
  });

  test("a list the server does not answer says so, and the next one still runs", async () => {
    let quiet = true;
    await atHouse({ CMSG_AUCTION_LIST_ITEMS: () => (quiet ? [] : lists([auction(11)])()) }, async (client) => {
      expect(await client.searchAuctions({ timeout: 60 })).toEqual({
        ok: false,
        status: "no_answer",
        hint: "the server did not answer searchAuctions, which is how it refuses one: the auctioneer is not within ~5y, or you are dead",
      });
      quiet = false;
      expect(await client.searchAuctions()).toMatchObject({ ok: true, total: 1 });
      expect(client.drainActionHints().map((h) => `${h.action}:${h.status}`)).toEqual(["searchAuctions:no_answer"]);
    });
  });

  test("with no house open, or walked away from it, nothing is sent", async () => {
    await atHouse({}, async (client, stub) => {
      stub.push(JSON.stringify(selfArrived(++seq, LOGIN_POS)));
      await client.events.waitFor((e) => e.seq === seq, { timeout: 2000 });
      const before = stub.actions.length;
      for (const r of [await client.searchAuctions(), await client.myAuctions(), await client.postAuction("gritstone charm", { bid: 1 }), await client.bidAuction(1, 1), await client.cancelAuction(1)])
        expect(r).toMatchObject({ ok: false, status: "too_far", distance: 35, hint: "the auctioneer is 35y away — interact range is ~5y; moveTo it first" });
      expect(stub.actions.length).toBe(before);
    });
    const stub = startStub({ onConnect: () => frames([...loginSequence, selfCreate]) });
    const client = await connect({ baseUrl: stub.baseUrl, token: "t", events: { reconnect: false } });
    await client.createSession({ character: "Fenwick" });
    expect(await client.searchAuctions()).toMatchObject({ ok: false, status: "no_auctioneer" });
    client.close();
    await stub.stop();
  });
});

describe("auction mail", () => {
  const mail = (answer: number, body: string, type = 2) => ({ type, subject: `${ITEM_ENTRY}:0:${answer}:77:5`, body });
  const numbers = "500:900:100:25:3600:437586688";

  test("the codes read as the sale they are about, and never as the other player", () => {
    const sold = auctionMailOf(mail(2, `               9:${numbers}`))!;
    expect(sold).toEqual({ kind: "sold", auctionId: 77, itemId: ITEM_ENTRY, count: 5, bid: 500, buyout: 900, deposit: 100, cut: 25 });
    expect(auctionMailText(sold, "Gritstone Charm")).toEqual({
      subject: "Auction successful: Gritstone Charm x5",
      body: "Sold for 500 copper. This mail holds that plus the deposit of 100 less the house's cut of 25.",
    });
    const pending = auctionMailOf(mail(6, `               9:${numbers}`))!;
    expect(pending.moneyDelayMs).toBe(3_600_000);
    expect(auctionMailText(pending, undefined).body).toContain("575 copper (the price plus the deposit of 100 less the house's cut of 25) comes in a second mail 60 minutes after the sale");
    expect([0, 1, 3, 4, 5].map((a) => auctionMailOf(mail(a, `               9:${numbers}`))!.kind)).toEqual(["outbid", "won", "expired", "bidder_refund", "cancelled"]);
  });

  test("a player's letter in the same shape, and a mail that is not in it, stay as written", () => {
    expect(auctionMailOf(mail(2, `               9:${numbers}`, 0))).toBeUndefined();
    expect(auctionMailOf({ type: 2, subject: "hello", body: "" })).toBeUndefined();
  });
});
