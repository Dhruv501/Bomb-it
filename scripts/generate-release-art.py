"""Original Fuse Circuit sprite art. Requires Pillow. Run from the project root."""
from pathlib import Path
from PIL import Image, ImageDraw
import math

OUTPUT = Path('assets')
SIZE = 384
INK = '#101d34'
PILOT_MATTE = '#f3ddb5'
TILE_MATTE = '#15243a'

def shade(color, factor):
    rgb = tuple(int(color[i:i+2],16) for i in (1,3,5))
    return tuple(min(255,round(v*factor)) for v in rgb)

def paint_pilot(kind, color):
    picture=Image.new('RGB',(SIZE,SIZE),PILOT_MATTE)
    d=ImageDraw.Draw(picture)
    for x in (109,215):
        d.rounded_rectangle((x,271,x+63,348),radius=29,fill='#354a6b',outline=INK,width=10)
    if kind=='antenna':
        for x,tip in ((100,63),(284,321)):
            d.line((x,133,tip,67),fill=INK,width=22)
            d.ellipse((tip-24,41,tip+24,89),fill=color,outline=INK,width=9)
    if kind=='ears':
        for a in ([(68,143),(60,51),(140,109)],[(244,105),(325,51),(314,147)]):
            d.polygon(a,fill=color,outline=INK,width=9)
    d.rounded_rectangle((48,91,336,312),radius=100,fill=shade(color,.71),outline=INK,width=12)
    d.rounded_rectangle((58,100,326,291),radius=94,fill=color)
    d.arc((85,110,299,282),198,306,fill=shade(color,1.35),width=10)
    d.rounded_rectangle((80,148,304,252),radius=47,fill='#1c3550',outline=INK,width=8)
    d.rounded_rectangle((91,158,293,241),radius=37,fill='#29496a')
    for x in (135,224):
        d.rounded_rectangle((x,180,x+25,207),radius=10,fill='#d9fff3')
    d.arc((177,198,207,221),0,180,fill='#d9fff3',width=5)
    if kind=='visor':
        d.rounded_rectangle((101,104,277,139),radius=14,fill='#395f9b',outline=INK,width=6)
        d.rounded_rectangle((148,111,230,121),radius=4,fill='#bdedff')
    elif kind=='headphones':
        d.arc((45,74,339,308),191,349,fill=INK,width=21)
        for x in (39,304):
            d.rounded_rectangle((x,156,x+42,234),radius=16,fill='#5866ab',outline=INK,width=7)
    elif kind=='ears':
        d.rounded_rectangle((96,263,288,294),radius=13,fill='#ec546a',outline=INK,width=6)
        d.polygon([(228,274),(280,278),(280,319),(242,304)],fill='#fb7b7c',outline=INK,width=5)
    d.ellipse((151,111,175,120),fill='#f6ffef')
    return picture

TILES = {
    'stripe':('#5d7c9c','#ffe18a'),'donut':('#dc81b3','#ffdcb0'),
    'can':('#438c9f','#a9f6e0'),'wafer':('#b17b55','#ffd99c'),
    'metal':('#5c7598','#c1d3df'),'ice':('#539aca','#bdf9ff'),
    'crate':('#8f583d','#e6a86c'),'barrel':('#5b7990','#7ef2c6'),
    'stone':('#64758d','#c4cbd3'),'shrub':('#4b8875','#a8e58c'),
    'plant':('#447c74','#a9e9a5'),'basket':('#997459','#e5b97d')
}
def paint_tile(name):
    picture=Image.new('RGB',(SIZE,SIZE),TILE_MATTE)
    d=ImageDraw.Draw(picture)
    body, accent=TILES[name]
    if name=='donut':
        d.ellipse((28,40,356,344),fill=body,outline=INK,width=12)
        d.ellipse((119,123,265,261),fill=TILE_MATTE,outline=INK,width=8)
        for i in range(9):
            angle=math.tau*i/9
            x,y=192+120*math.cos(angle),192+108*math.sin(angle)
            d.line((x-8,y+5,x+8,y-5),fill=accent,width=8)
        return picture
    if name in ('shrub','plant'):
        d.rounded_rectangle((83,173,301,325),radius=35,fill='#977258',outline=INK,width=10)
        for cx,cy,r in ((112,161,75),(194,135,91),(266,169,72)):
            d.ellipse((cx-r,cy-r,cx+r,cy+r),fill=body,outline=INK,width=9)
            d.arc((cx-r+16,cy-r+15,cx+r-14,cy+r-10),190,292,fill=accent,width=9)
        return picture
    ellipses=name in ('can','barrel')
    radius=64 if ellipses else 34
    d.rounded_rectangle((34,52,350,337),radius=radius,fill=shade(body,.67),outline=INK,width=10)
    d.rounded_rectangle((43,48,341,309),radius=radius,fill=body,outline=INK,width=9)
    d.rounded_rectangle((61,66,323,293),radius=radius-12,outline=accent,width=6)
    if name=='stripe':
        for x in (82,143,204,265):
            d.line((x,267,x+46,116),fill=accent,width=18)
    elif name=='ice':
        d.polygon([(100,98),(220,90),(298,198),(232,273),(94,235)],fill=accent)
        d.line((115,94,207,170,170,240),fill='#6ba9d2',width=9)
    elif name in ('crate','wafer','basket'):
        for y in (115,180,245):
            d.line((76,y,307,y),fill=shade(body,.7),width=8)
        if name=='crate':
            d.line((88,261,292,92),fill=accent,width=27)
        else:
            for x in (120,192,264):
                d.line((x,87,x,278),fill=accent,width=8)
    elif ellipses:
        d.ellipse((58,56,326,134),fill=accent,outline=INK,width=8)
        d.line((67,229,318,229),fill=accent,width=14)
    else:
        for x,y in ((92,103),(292,103),(92,258),(292,258)):
            d.ellipse((x-10,y-10,x+10,y+10),fill=accent,outline=INK,width=4)
        d.line((113,209,163,154,222,191,270,136),fill=accent,width=9)
    return picture

POWER_COLORS={'capacity':'#e3a05c','range':'#ee7962','speed':'#66d5b2',
              'shield':'#75a5e2','kick':'#dfa7ed','invincible':'#f1cf6e'}
def paint_power(name):
    picture=Image.new('RGB',(SIZE,SIZE),INK)
    d=ImageDraw.Draw(picture)
    color=POWER_COLORS[name]
    d.ellipse((4,4,380,380),fill=color,outline=INK,width=14)
    d.ellipse((31,31,353,353),fill=shade(color,.72),outline='#fff3d9',width=9)
    fill='#fff5d9'
    symbols={
        'speed':[(198,73),(106,214),(178,213),(159,311),(272,160),(199,161)],
        'range':[(185,79),(249,131),(238,174),(285,157),(275,256),(193,308),(110,251),(114,172),(148,187)],
        'shield':[(191,76),(275,113),(269,209),(238,266),(191,300),(140,265),(112,209),(109,113)],
        'kick':[(95,156),(160,156),(212,206),(281,219),(278,276),(100,276)],
        'invincible':[(192,76),(223,159),(312,159),(243,215),(268,303),(192,251),(116,303),(141,215),(72,159),(161,159)]
    }
    if name=='capacity':
        d.ellipse((91,130,248,287),fill=fill,outline=INK,width=9)
        d.line((220,143,244,103,277,106),fill=fill,width=15)
        d.line((263,200,301,200),fill=fill,width=11)
        d.line((282,181,282,219),fill=fill,width=11)
    else:
        d.polygon(symbols[name],fill=fill,outline=INK,width=9)
    return picture

def sheet(name, size, items, painter, matte):
    atlas=Image.new('RGB',size,matte)
    for label,(x,y,w,h) in items.items():
        image=painter(label)
        factor=min(w,h)/SIZE
        scaled=round(SIZE*factor)
        atlas.paste(image.resize((scaled,scaled),Image.Resampling.LANCZOS),
                    (x+(w-scaled)//2,y+(h-scaled)//2))
    atlas.save(OUTPUT/(name+'.jpg'),quality=94,subsampling=0,optimize=True)

pilots={'mint':(175,504,450,423),'coral':(2157,510,421,429),
        'amber':(855,467,390,472),'violet':(1459,517,515,411)}
styles={'mint':('antenna','#6de4c0'),'coral':('ears','#fa867f'),
        'amber':('visor','#f9ce63'),'violet':('headphones','#bca0ee')}
sheet('pilots',(2752,1536),pilots,lambda name:paint_pilot(*styles[name]),PILOT_MATTE)
obstacles=dict(zip(TILES,[(676,88,376,383),(1206,144,340,303),(1753,106,279,352),(2241,145,341,306),
                          (675,578,377,409),(1188,564,380,449),(1707,574,367,431),(2240,558,341,462),
                          (675,1076,377,414),(1182,1067,389,411),(1705,1028,376,473),(2218,1097,374,386)]))
sheet('obstacles',(2752,1536),obstacles,paint_tile,TILE_MATTE)
powers=dict(zip(POWER_COLORS,[(501,83,393,393),(1179,83,394,394),(1858,83,394,394),
                             (501,567,393,395),(1858,568,394,394),(1179,1050,394,395)]))
sheet('powers',(2560,1536),powers,paint_power,INK)
