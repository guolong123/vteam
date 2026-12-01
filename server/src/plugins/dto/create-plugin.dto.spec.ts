import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreatePluginDto } from './create-plugin.dto';
import { UpdatePluginDto } from './update-plugin.dto';

describe('CreatePluginDto multipart fields', () => {
  it('parses enabled and options from multipart strings', async () => {
    const dto = plainToInstance(CreatePluginDto, {
      name: 'demo',
      sourceType: 'file',
      enabled: 'false',
      options: '{"strict":true}',
    });
    const errors = await validate(dto);
    expect(errors).toHaveLength(0);
    expect(dto.enabled).toBe(false);
    expect(dto.options).toEqual({ strict: true });
  });

  it('rejects malformed options JSON', async () => {
    const dto = plainToInstance(CreatePluginDto, {
      name: 'demo',
      sourceType: 'file',
      options: '{bad json',
    });
    expect((await validate(dto)).length).toBeGreaterThan(0);
  });

  it.each([
    { name: null },
    { description: null },
    { sourceSpec: null },
    { options: null },
    { enabled: null },
  ])('rejects explicit null in create/update fields: %j', async (patch) => {
    const created = plainToInstance(CreatePluginDto, {
      name: 'demo',
      sourceType: 'npm',
      sourceSpec: 'demo',
      ...patch,
    });
    const updated = plainToInstance(UpdatePluginDto, patch);
    expect((await validate(created)).length).toBeGreaterThan(0);
    expect((await validate(updated)).length).toBeGreaterThan(0);
  });
});
