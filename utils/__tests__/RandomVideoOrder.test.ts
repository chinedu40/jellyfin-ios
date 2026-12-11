/**
 * Copyright (c) 2026 Jellyfin Contributors
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';

import { create, type InternalAxiosRequestConfig } from 'axios';

const script = readFileSync(resolve(__dirname, '../../assets/js/plugins/RandomVideoOrder.staticjs'), 'utf8');
const grid = '/Items?userId=me&startIndex=0&sortOrder=Ascending&parentId=videos&includeItemTypes=Folder&includeItemTypes=Video&sortBy=Random&imageTypeLimit=1';
const legacyGrid = {
	ParentId: 'movies', IncludeItemTypes: 'Movie', SortBy: 'Random',
	SortOrder: 'Ascending', ImageTypeLimit: 1, StartIndex: 0, Limit: 100
};

function setup() {
	const doc = document.implementation.createHTMLDocument();
	const page = doc.createElement('div');
	doc.body.appendChild(page);
	const show = (id: string) => {
		page.id = id;
		page.dispatchEvent(new CustomEvent('viewbeforeshow', { bubbles: true }));
	};

	let draw = 0;
	const result = () => ({ Items: [{ Type: 'Video', Id: String(++draw) }] });
	const adapter = jest.fn(async (config: InternalAxiosRequestConfig) => ({
		config, data: result(), headers: {}, status: 200, statusText: 'OK'
	}));
	const axiosInstance = create({ adapter });
	const getItems = jest.fn<Promise<ReturnType<typeof result>>, [ string, object ]>(async () => result());
	const subscribe = jest.fn();
	const client = { getItems, subscribe, serverId: () => 'server', getCurrentUserId: () => 'me' };
	const handlers: Record<string, () => void> = {};
	const events = {
		on: (_target: unknown, name: string, handler: () => void) => { handlers[name] = handler; },
		trigger: jest.fn()
	};
	const ServerConnections = {
		currentApiClient: () => client,
		getApi: () => ({ axiosInstance })
	};

	// Run the exact asset loaded in the WebView, with an isolated document.
	const Plugin = new Function('window', 'document', script + '\nreturn window.RandomVideoOrder();')({ location }, doc);
	new Plugin({ events, ServerConnections });
	show('indexPage');
	return { show, page, axiosInstance, client, getItems, adapter, subscribe, events, handlers };
}

describe('Random video order', () => {
	beforeEach(() => localStorage.clear());

	it('keeps the grid on return from playback and updates watched status', async () => {
		const { show, axiosInstance, adapter, subscribe } = setup();
		const first = await axiosInstance.get(grid);
		show('itemDetailPage');
		show('videoOsdPage');
		subscribe.mock.calls[0][1]({ Data: { UserId: 'me', UserDataList: [{ ItemId: '1', Played: true }] } });
		show('homevideos');
		const again = await axiosInstance.get(grid);
		expect(again.data.Items[0].Id).toBe(first.data.Items[0].Id);
		expect(again.data.Items[0].UserData.Played).toBe(true);
		expect(adapter).toHaveBeenCalledTimes(1);
		show('indexPage');
		expect((await axiosInstance.get(grid)).data).not.toEqual(again.data);
		expect(adapter).toHaveBeenCalledTimes(2);
	});

	it('invalidates Web’s persisted random query once on a fresh launch', async () => {
		const original = setup();
		await original.axiosInstance.get(grid);
		const restarted = setup();
		restarted.show('homevideos');
		expect(restarted.events.trigger).toHaveBeenCalledWith(expect.anything(), 'REFRESH_NEEDED');
		expect(restarted.events.trigger).toHaveBeenCalledTimes(1);
		expect(localStorage.length).toBe(0);
	});

	it('separates libraries, filters, pagination and users', async () => {
		const { axiosInstance, adapter } = setup();
		const first = await axiosInstance.get(grid);
		for (const url of [
			grid.replace('videos', 'another'), grid + '&filters=IsFavorite',
			grid.replace('startIndex=0', 'startIndex=100'), grid.replace('me&', 'other&')
		]) {
			expect((await axiosInstance.get(url)).data).not.toEqual(first.data);
		}
		expect((await axiosInstance.get(grid)).data).toEqual(first.data);
		expect(adapter).toHaveBeenCalledTimes(5);
	});

	it('leaves normal sorts, audio, genre suggestions and playback requests alone', async () => {
		const { axiosInstance, client, adapter, getItems, events, show } = setup();
		for (const url of [
			grid.replace('Random', 'SortName'), grid.replace('Video', 'Audio'),
			grid + '&enableTotalRecordCount=false', grid.replace('/Items?', '/Items/id/ThemeMedia?')
		]) {
			await axiosInstance.get(url);
			await axiosInstance.get(url);
		}
		const shuffle = { ...legacyGrid, Limit: 300, Fields: 'PrimaryImageAspectRatio,Chapters,Trickplay' };
		await client.getItems('me', shuffle);
		await client.getItems('me', shuffle);
		show('indexPage');
		expect(adapter).toHaveBeenCalledTimes(8);
		expect(getItems).toHaveBeenCalledTimes(2);
		expect(events.trigger).not.toHaveBeenCalled();
	});

	it('leaves the legacy Shuffle button independent even for a 300-item grid', async () => {
		const { client, page, getItems } = setup();
		const gridOf300 = { ...legacyGrid, Limit: 300 };
		const first = await client.getItems('me', gridOf300);
		const shuffle = page.ownerDocument.createElement('button');
		shuffle.className = 'btnShuffle';
		page.appendChild(shuffle);
		shuffle.click();
		expect(await client.getItems('me', gridOf300)).not.toEqual(first);
		expect(getItems).toHaveBeenCalledTimes(2);
	});

	it('reuses a legacy random page only within the signed-in session', async () => {
		const { show, client, handlers, getItems } = setup();
		const first = await client.getItems('me', legacyGrid);
		show('itemDetailPage');
		show('moviesPage');
		expect(await client.getItems('me', { ...legacyGrid })).toEqual(first);
		expect(getItems).toHaveBeenCalledTimes(1);
		handlers.localusersignedout();
		handlers.localusersignedin();
		expect(await client.getItems('me', legacyGrid)).not.toEqual(first);
	});

	it('discards a late response after Home and retries a failed request', async () => {
		const { show, client, getItems } = setup();
		const pending = client.getItems('me', legacyGrid);
		show('indexPage');
		await pending;
		getItems.mockRejectedValueOnce(new Error('offline'));
		await expect(client.getItems('me', legacyGrid)).rejects.toThrow('offline');
		expect(await client.getItems('me', legacyGrid)).not.toEqual(await pending);
	});
});
