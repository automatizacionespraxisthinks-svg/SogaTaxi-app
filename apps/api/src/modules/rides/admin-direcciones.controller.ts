import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pointSchema } from '@tax/shared';
import { zodBody } from '../../common/zod.pipe';
import { AppError } from '../../common/problem';
import { SessionGuard } from '../identity/guards';
import { BarriosService } from '../pricing/barrios.service';
import { DireccionesConProblemasService } from './direcciones-con-problemas';
import { DireccionesFijadasService } from './direcciones-fijadas';
import type { Actor } from './rides.service';

const nota = z.string().trim().max(200, 'La nota no puede pasar de 200 caracteres').optional();

/** Desde la lista (`problemaId`) o a mano (`texto`): una de las dos. */
const guardarSchema = z
  .object({
    problemaId: z.string().uuid().optional(),
    texto: z.string().trim().min(3).max(200).optional(),
    point: pointSchema,
    nota,
    confirmado: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.problemaId) !== Boolean(v.texto), 'Indique la dirección de la lista o escríbala, una de las dos');

const corregirSchema = z.object({ point: pointSchema, nota, confirmado: z.boolean().optional() });

function operadora(request: FastifyRequest): Actor {
  const user = request.user;
  if (!user) throw new AppError('UNAUTHORIZED', 'Sin usuario en la petición');
  return { kind: 'operator', name: user.name, id: user.id, role: user.role, ip: request.ip };
}

/**
 * La pestaña «Direcciones» del panel (11/12/2026, estándar §6 y §8): las que
 * dieron problema, por revisar, y las que la oficina ya guardó.
 *
 * La ve y la usa toda la oficina con sesión, como el catálogo de lugares
 * (decisión del 10/12/2026: guardan todas las asesoras y operadoras, con
 * registro de quién). Nada de aquí detiene una carrera.
 */
@Controller('v1/admin/direcciones')
@UseGuards(SessionGuard)
export class AdminDireccionesController {
  constructor(
    private readonly conProblemas: DireccionesConProblemasService,
    private readonly fijadas: DireccionesFijadasService,
    private readonly barrios: BarriosService,
  ) {}

  /**
   * En qué barrio cae un punto, para avisarle a la operadora cuando lo mueve
   * a un barrio distinto del que dijo el cliente (pantalla 7). `null` fuera
   * de los barrios del plano.
   */
  @Get('barrio')
  barrio(@Query('lat') lat: string, @Query('lng') lng: string) {
    const punto = pointSchema.safeParse({ lat: Number(lat), lng: Number(lng) });
    if (!punto.success) throw new AppError('VALIDATION_FAILED', 'Punto no válido');
    return { barrio: this.barrios.barrioDe(punto.data) };
  }

  /** Las que el sistema no pudo ubicar bien, las más pedidas primero. */
  @Get('por-revisar')
  porRevisar() {
    return this.conProblemas.porRevisar();
  }

  /** La operadora la quita de la lista sin guardarla. */
  @Post('por-revisar/:id/descartar')
  @HttpCode(200)
  descartar(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.conProblemas.descartar(id, operadora(request));
  }

  /** La devuelve a la lista: el «Deshacer» de descartar o de guardar. */
  @Post('por-revisar/:id/restaurar')
  @HttpCode(200)
  restaurar(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.conProblemas.restaurar(id, operadora(request));
  }

  /** Las guardadas, cada una con el barrio donde cae su punto. */
  @Get('guardadas')
  async guardadas() {
    return (await this.fijadas.listar()).map((f) => ({ ...f, barrio: this.barrios.barrioDe(f.point) }));
  }

  /**
   * Guarda el punto de una dirección. Con 409 `FAR_FROM_SOURCES` el panel
   * muestra el aviso y, si la operadora insiste, repite con `confirmado`.
   */
  @Post('guardadas')
  async guardar(@Req() request: FastifyRequest, @Body(zodBody(guardarSchema)) body: z.infer<typeof guardarSchema>) {
    const texto = body.problemaId ? (await this.conProblemas.porId(body.problemaId)).direccion : body.texto!;
    return this.fijadas.guardar({ texto, point: body.point, nota: body.nota, confirmado: body.confirmado }, operadora(request));
  }

  @Patch('guardadas/:id')
  corregir(
    @Req() request: FastifyRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zodBody(corregirSchema)) body: z.infer<typeof corregirSchema>,
  ) {
    return this.fijadas.corregir(id, body, operadora(request));
  }

  @Delete('guardadas/:id')
  quitar(@Req() request: FastifyRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.fijadas.quitar(id, operadora(request));
  }
}
