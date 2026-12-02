import { ProviderContext } from "../types";
import { getProviderRuntimeCache } from "./mappings/runtimeCache";

const url = "https://raw.githubusercontent.com/n0kito/vega-providers/main/catalogs/animeunity/cx-favorites.json";
type FavoritesCatalog = {schema: 1; titles: any[]};

export async function readCxFavorites(context: ProviderContext, signal?: AbortSignal): Promise<any[]> {
  const cache = getProviderRuntimeCache(context);
  const key = "animeunity:cx:assets:cx-favorites.json";
  let request = cache.get(key) as Promise<FavoritesCatalog> | undefined;
  if (!request) {
    request = context.axios.get(url, {timeout: 12000, signal})
      .then(({data}) => {
        if (data?.schema !== 1 || !Array.isArray(data.titles)) {
          throw new Error("Invalid AnimeUnity favorites catalog");
        }
        return data;
      }).catch(error => {cache.delete(key); throw error;});
    cache.set(key, request);
  }
  return (await request).titles;
}
