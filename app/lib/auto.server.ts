import { aiAlt, listProductImages, saveAlt, templateAlt } from "./alt.server";
import { registerJob } from "./jobs.server";
import { aiMeta, getResources, saveMeta, templateMeta } from "./meta.server";
import { AI_COST } from "./plans";
import { readSettings } from "./settings";
import { LimitError, refund, spend } from "./usage.server";

/**
 * Auto-optimises a newly created product (products/create webhook): fills
 * empty SEO fields and alt text by template or AI. It never overwrites what
 * the merchant wrote, and out of AI credits it falls back to the template.
 */
export const AUTO_JOB = "auto.product";

registerJob(AUTO_JOB, async (ctx) => {
  const { productId } = ctx.job.payload as { productId: string };
  const settings = readSettings(ctx.shop.settings);
  const shopName = ctx.shop.name ?? ctx.shop.domain;
  const [product] = await getResources(ctx.admin, [productId]);
  if (!product || product.type !== "product") return { skipped: "Product not found" };

  /** Charges AI credits when AI mode is on; false means "use the template". */
  const useAi = async (cost: number) => {
    if (settings.autoMode !== "ai") return false;
    try {
      await spend(ctx.shop, "ai", cost, AUTO_JOB);
      return true;
    } catch (error) {
      if (error instanceof LimitError) return false;
      throw error;
    }
  };

  const done: string[] = [];
  if (settings.autoMeta && (!product.seoTitle?.trim() || !product.seoDescription?.trim())) {
    let next = templateMeta(product, settings, shopName);
    if (await useAi(AI_COST.meta)) {
      try {
        const [ai] = await aiMeta([product], settings, shopName, ctx.shop.plan);
        next = { title: ai.title || next.title, description: ai.description || next.description };
      } catch (error) {
        await refund(ctx.shop, "ai", AI_COST.meta);
        console.error("Auto meta: AI failed, used the template", error);
      }
    }
    await saveMeta(ctx.admin, {
      id: product.id,
      type: "product",
      ...(product.seoTitle?.trim() ? {} : { title: next.title }),
      ...(product.seoDescription?.trim() ? {} : { description: next.description }),
    });
    done.push("meta");
  }

  if (settings.autoAlt) {
    const images = (await listProductImages(ctx.admin, { productIds: [product.id] })).filter((i) => !i.alt?.trim());
    const alts: { mediaId: string; alt: string }[] = [];
    for (const image of images) {
      let alt = templateAlt(image, settings, shopName);
      if (await useAi(AI_COST.alt)) {
        try {
          alt = (await aiAlt(image, settings, ctx.shop.plan)) || alt;
        } catch (error) {
          await refund(ctx.shop, "ai", AI_COST.alt);
          console.error("Auto alt: AI failed, used the template", error);
        }
      }
      if (alt) alts.push({ mediaId: image.mediaId, alt });
    }
    await saveAlt(ctx.admin, alts);
    if (alts.length) done.push(`alt text on ${alts.length} images`);
  }
  return { done };
});
